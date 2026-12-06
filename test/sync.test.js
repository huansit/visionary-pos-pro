import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.PG_MEM = "1";
process.env.PG_MEM_AUTO_MIGRATE = "0";
process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.DEVICE_TOKEN_SECRET = "test-device-token-secret";
process.env.DEVICE_SETUP_KEY = "test-setup-key";
process.env.BCRYPT_ROUNDS = "10";
process.env.ADMIN_EMAIL_CODE_REQUIRED = "0";
process.env.WHATSAPP_APP_SECRET = "test-whatsapp-app-secret";

const { pool, serverNow } = await import("../src/db.js");
const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8")
  .replace(/,\s*CONSTRAINT devices_token_hash_is_bcrypt CHECK \(token_hash ~ '[^']+'\)/g, "")
  .replace(/,\s*CONSTRAINT user_records_have_no_plain_credentials CHECK \([\s\S]*?\n  \)/g, "")
  .replace(/,\s*CONSTRAINT credential_pin_hash_is_bcrypt CHECK \(pin_hash IS NULL OR pin_hash ~ '[^']+'\)/g, "")
  .replace(/,\s*CONSTRAINT credential_password_hash_is_bcrypt CHECK \(password_hash IS NULL OR password_hash ~ '[^']+'\)/g, "")
  .replace(/,\s*CONSTRAINT auth_verification_code_hash_is_bcrypt CHECK \(code_hash ~ '[^']+'\)/g, "");
await pool.query(schema);
const { default: app } = await import("../src/server.js");
const { preferCatalogRecord } = await import("../src/routes/sync.js");

after(async () => {
  await pool.end();
});

const state = {
  adminSessionToken: null,
  supervisorSessionToken: null,
  tokenA: null,
  tokenB: null,
  tokenC: null,
  terminal: null,
  loginTerminal: null,
  cashierId: null,
  cashierPin: null,
  managerId: null,
  managerEmail: null,
  assignedInvoiceNumber: null,
  invoice: {
    id: "inv-001",
    type: "invoice",
    branchId: "b_sip",
    clientTs: 1000,
    payload: { total: 42.5, lineCount: 2 },
  },
};

test("sync cursors receive strictly increasing server timestamps", () => {
  const issued = Array.from({ length: 40 }, () => serverNow());
  assert.equal(new Set(issued).size, issued.length);
  for (let index = 1; index < issued.length; index += 1) {
    assert.ok(issued[index] > issued[index - 1]);
  }
});

async function activateTestTerminal(name = "SIPCITY Cashier Till", branchId = "b_sip") {
  const activation = await withAdminSession(request(app)
    .post("/api/auth/terminal-activations")
    .send({ branchId, terminalName: name }))
    .expect(200);

  const activated = await request(app)
    .post("/api/auth/terminals/activate")
    .send({ activationCode: activation.body.code, appVersion: "2.0.2" })
    .expect(200);

  return { ...activated.body.terminal, secret: activated.body.terminalSecret };
}

function withAdminSession(req) {
  return req.set("X-Session-Token", state.adminSessionToken);
}

function withTerminalAuth(req, terminal, appVersion = "") {
  const authenticated = req
    .set("X-Terminal-UUID", terminal.uuid)
    .set("X-Terminal-Secret", terminal.secret);
  return appVersion ? authenticated.set("X-VISIONPOS-App-Version", appVersion) : authenticated;
}

test("public owner registration is disabled", async () => {
  const attempts = [
    ["/api/auth/send-code", { channel: "email", target: "new-owner@example.com" }],
    ["/api/auth/verify-code", { channel: "email", target: "new-owner@example.com", code: "123456" }],
    ["/api/auth/register-owner", {
      channel: "email",
      target: "new-owner@example.com",
      code: "123456",
      name: "New Owner",
      password: "Strong@123",
    }],
  ];

  for (const [endpoint, payload] of attempts) {
    await request(app)
      .post(endpoint)
      .send(payload)
      .expect(403)
      .expect({ error: "owner_registration_disabled" });
  }
});

test("1. registers two devices via /api/auth/device", async () => {
  const deviceA = await request(app)
    .post("/api/auth/device")
    .send({
      deviceId: "device-a",
      name: "Register A",
      branchId: "b_sip",
      setupKey: "test-setup-key",
    })
    .expect(200);
  assert.equal(deviceA.body.deviceId, "device-a");
  assert.ok(deviceA.body.token);
  state.tokenA = deviceA.body.token;

  const deviceB = await request(app)
    .post("/api/auth/device")
    .send({
      deviceId: "device-b",
      name: "Register B",
      branchId: "b_sip",
      setupKey: "test-setup-key",
    })
    .expect(200);
  assert.equal(deviceB.body.deviceId, "device-b");
  assert.ok(deviceB.body.token);
  state.tokenB = deviceB.body.token;

  const deviceC = await request(app)
    .post("/api/auth/device")
    .send({
      deviceId: "device-c",
      name: "Cape Town Register",
      branchId: "b_cpt",
      setupKey: "test-setup-key",
    })
    .expect(200);
  assert.equal(deviceC.body.deviceId, "device-c");
  assert.ok(deviceC.body.token);
  state.tokenC = deviceC.body.token;
});

test("1a. provisions an admin session for management routes", async () => {
  const passwordHash = await bcrypt.hash("Admin@123", 10);
  await pool.query(
    `INSERT INTO credentials (id, kind, name, email, password_hash, branch_id, rights, status, email_verified)
     VALUES ($1, 'admin', $2, $3, $4, NULL, $5::jsonb, 'active', true)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       email = EXCLUDED.email,
       password_hash = EXCLUDED.password_hash,
       rights = EXCLUDED.rights,
       status = 'active',
       email_verified = true`,
    ["admin-owner", "Owner Admin", "admin.auth@example.com", passwordHash, JSON.stringify({ admin: true, role: "Admin" })]
  );

  const login = await request(app)
    .post("/api/auth/login")
    .send({ identifier: "admin.auth@example.com", password: "Admin@123" })
    .expect(200);
  assert.equal(login.body.account.role, "Admin");
  assert.ok(login.body.sessionToken);
  state.adminSessionToken = login.body.sessionToken;
});

test("1ab. renamed expense categories retain their ID and reach cashier terminals", async () => {
  const categoryId = "excat_sync_rename";
  const createdAt = Date.now();
  const original = {
    id: categoryId,
    type: "expenseCategory",
    updatedAt: createdAt,
    payload: {
      name: "Old category name",
      icon: "wallet",
      active: true,
      order: 20,
    },
  };
  const renamed = {
    ...original,
    updatedAt: createdAt + 1,
    payload: { ...original.payload, name: "Current category name" },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [original, renamed] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.deepEqual(res.body.accepted, [categoryId, categoryId]);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const categories = res.body.events.filter((event) => event.type === "expenseCategory" && event.id === categoryId);
      assert.equal(categories.length, 1);
      assert.equal(categories[0].payload.name, "Current category name");
    });

  const expenseId = "expense-stale-category-name";
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: expenseId,
        type: "expense",
        branchId: "b_sip",
        updatedAt: createdAt + 2,
        payload: {
          categoryId,
          category: "Old category name",
          amountCents: 5000,
          status: "approved",
        },
      }],
    })
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const expense = res.body.events.find((event) => event.type === "expense" && event.id === expenseId);
      assert.equal(expense?.payload?.categoryId, categoryId);
      assert.equal(expense?.payload?.category, "Current category name");
  });
});

test("1ac. transfers receive sequential server numbers and idempotent retries keep their number", async () => {
  const createdAt = Date.now();
  const first = {
    id: "transfer-sequence-1",
    type: "borrowing",
    branchId: "b_sip",
    clientTs: createdAt,
    payload: {
      number: `TRF-${createdAt}`,
      fromBranchId: "b_sip",
      toBranchId: "b_cpt",
      items: [{ productId: "transfer-product-1", productName: "Transfer Product", qty: 1 }],
      qty: 1,
      status: "completed",
      ts: createdAt,
    },
  };
  const second = {
    ...first,
    id: "transfer-sequence-2",
    clientTs: createdAt + 1,
    payload: { ...first.payload, number: `TRF-${createdAt + 1}`, ts: createdAt + 1 },
  };
  const movement = {
    id: "transfer-sequence-movement",
    type: "stockMovement",
    branchId: "b_sip",
    clientTs: createdAt + 2,
    payload: {
      transferId: second.id,
      transferNumber: second.payload.number,
      productId: "transfer-product-1",
      branchId: "b_sip",
      qty: -1,
      reason: `Transfer to Cape Town (${second.payload.number})`,
      ts: createdAt + 2,
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [first, second, movement] })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.transferNumbers[first.id], "TRF-000001");
      assert.equal(res.body.transferNumbers[second.id], "TRF-000002");
      assert.deepEqual(res.body.rejected, []);
    });

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [first] })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.transferNumbers[first.id], "TRF-000001");
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const firstTransfer = res.body.events.find((event) => event.id === first.id);
      const secondTransfer = res.body.events.find((event) => event.id === second.id);
      const storedMovement = res.body.events.find((event) => event.id === movement.id);
      assert.equal(firstTransfer?.payload?.number, "TRF-000001");
      assert.equal(firstTransfer?.payload?.transferSequence, 1);
      assert.equal(secondTransfer?.payload?.number, "TRF-000002");
      assert.equal(secondTransfer?.payload?.transferSequence, 2);
      assert.equal(storedMovement?.payload?.transferNumber, "TRF-000002");
      assert.equal(storedMovement?.payload?.reason, "Transfer to Cape Town (TRF-000002)");
    });

  const sequence = await pool.query("SELECT last_number FROM transfer_sequences WHERE sequence_key = 'global'");
  assert.equal(Number(sequence.rows[0]?.last_number), 2);
});

test("1ad. received purchase status replaces the ordered version and cannot be reverted by a stale write", async () => {
  const purchaseId = "purchase-received-sync";
  const orderedAt = Date.now();
  const ordered = {
    id: purchaseId,
    type: "purchase",
    branchId: "b_sip",
    clientTs: orderedAt,
    payload: {
      batchId: "purchase-batch-sync",
      batchNo: "PO-SYNC",
      branchId: "b_sip",
      productId: "purchase-product-sync",
      productName: "Sync Test Product",
      supplierName: "Sync Test Supplier",
      qty: 2,
      status: "ordered",
      ts: orderedAt,
    },
  };
  const receivedAt = orderedAt + 100;
  const received = {
    ...ordered,
    clientTs: undefined,
    updatedAt: receivedAt,
    payload: { ...ordered.payload, status: "received", receivedAt, updatedAt: receivedAt },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [ordered, received, { ...ordered, clientTs: orderedAt + 10 }] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.deepEqual(res.body.accepted, [purchaseId, purchaseId, purchaseId]);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const purchases = res.body.events.filter((event) => event.type === "purchase" && event.id === purchaseId);
      assert.equal(purchases.length, 1);
      assert.equal(purchases[0].payload.status, "received");
      assert.equal(purchases[0].payload.receivedAt, receivedAt);
      assert.equal(purchases[0].updatedAt, receivedAt);
    });

  const eventRows = await pool.query("SELECT id FROM events WHERE id = $1 AND type = 'purchase'", [purchaseId]);
  const recordRows = await pool.query("SELECT id FROM records WHERE id = $1 AND type = 'purchase'", [purchaseId]);
  assert.equal(eventRows.rowCount, 0);
  assert.equal(recordRows.rowCount, 1);
});

test("1aa. branch users require an active terminal in their branch", async () => {
  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "cashier-without-terminal",
      name: "Cashier Without Terminal",
      role: "Cashier",
      pin: "6611",
      branchId: "b_sip",
      rights: ["sell"],
    }))
    .expect(409)
    .expect((res) => {
      assert.equal(res.body.error, "branch_terminal_required");
    });
});

test("1ab. supervisors and managers support all-branch or selected-branch access without a terminal", async () => {
  const supervisor = await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "supervisor-all-branches",
      name: "All Branch Supervisor",
      role: "Supervisor",
      email: "supervisor.all@example.com",
      password: "Supervisor@123",
      branchId: "",
      rights: ["sales", "customers", "inventory"],
    }))
    .expect(200);
  assert.equal(supervisor.body.account.role, "Supervisor");
  assert.equal(supervisor.body.account.branchId, null);

  const supervisorLogin = await request(app)
    .post("/api/auth/login")
    .send({ identifier: "supervisor.all@example.com", password: "Supervisor@123" })
    .expect(200);
  state.supervisorSessionToken = supervisorLogin.body.sessionToken;

  const manager = await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "manager-cape-town",
      name: "Cape Town Manager",
      role: "Manager",
      email: "manager.cape@example.com",
      password: "Manager@123",
      branchId: "b_cpt",
      rights: ["sales", "customers", "inventory", "reports"],
    }))
    .expect(200);
  assert.equal(manager.body.account.role, "Manager");
  assert.equal(manager.body.account.branchId, "b_cpt");
});

test("1ac. supervisors cannot view or manage cashier terminals", async () => {
  assert.ok(state.supervisorSessionToken);

  await request(app)
    .get("/api/auth/terminals")
    .set("X-Session-Token", state.supervisorSessionToken)
    .expect(403)
    .expect({ error: "insufficient_role" });

  await request(app)
    .post("/api/auth/terminal-activations")
    .set("X-Session-Token", state.supervisorSessionToken)
    .send({ branchId: "b_sip", terminalName: "Unauthorized Supervisor Till" })
    .expect(403)
    .expect({ error: "insufficient_role" });
});

test("1b. activates a desktop terminal and authenticates sync with terminal headers", async () => {
  const activation = await withAdminSession(request(app)
    .post("/api/auth/terminal-activations")
    .send({ branchId: "b_sip", terminalName: "SIPCITY Till 1" }))
    .expect(200);
  assert.ok(activation.body.code);

  const activated = await request(app)
    .post("/api/auth/terminals/activate")
    .send({ activationCode: activation.body.code, appVersion: "2.0.2" })
    .expect(200);
  assert.ok(activated.body.terminal.uuid);
  assert.ok(activated.body.terminalSecret);
  state.terminal = { ...activated.body.terminal, secret: activated.body.terminalSecret };

  await withTerminalAuth(
    request(app).get("/api/sync/pull?since=0"),
    state.terminal,
    "2.0.59"
  )
    .expect(200);

  await withAdminSession(request(app)
    .get("/api/auth/terminals")
    )
    .expect(200)
    .expect((res) => {
      const terminal = res.body.terminals.find((item) => item.uuid === state.terminal.uuid);
      assert.ok(terminal);
      assert.equal(terminal.appVersion, "2.0.59");
    });
});

test("device repairs are delivered only to their target and report completion", async () => {
  const devices = await withAdminSession(request(app).get("/api/auth/terminals")).expect(200);
  const browser = devices.body.browserSessions.find((item) => item.accountName);
  assert.ok(browser);
  const cases = [
    ["browser", browser.id, withAdminSession],
    ["terminal", state.terminal.uuid, (req) => withTerminalAuth(req, state.terminal)],
  ];
  for (const [kind, targetId, authenticate] of cases) {
    const queued = await withAdminSession(request(app).post("/api/auth/device-repairs"))
      .send({ kind, targetId, action: "cache-sync" }).expect(200);
    await authenticate(request(app).post("/api/auth/device-repairs/" + kind)).send({}).expect(200)
      .expect(({ body }) => assert.deepEqual(body.repair, { id: queued.body.id, action: "cache-sync" }));
    await authenticate(request(app).post("/api/auth/device-repairs/" + kind))
      .send({ id: queued.body.id, outcome: "completed" }).expect(200);
    await authenticate(request(app).post("/api/auth/device-repairs/" + kind)).send({}).expect(200)
      .expect(({ body }) => assert.equal(body.repair, null));
    await withAdminSession(request(app).get("/api/auth/terminals")).expect(200)
      .expect(({ body }) => assert.equal(body.latestRepairs[kind + ":" + targetId].status, "completed"));
  }
});

test("1c. terminal branch is server-owned and cannot be changed by clients", async () => {
  const activation = await withAdminSession(request(app)
    .post("/api/auth/terminal-activations")
    .send({ branchId: "b_cpt", terminalName: "Cape Town Till" }))
    .expect(200);
  assert.equal(activation.body.branchId, "b_cpt");

  const spoofed = await request(app)
    .post("/api/auth/terminals/activate")
    .send({ activationCode: activation.body.code, appVersion: "2.0.2" })
    .expect(200);
  assert.equal(spoofed.body.terminal.branchId, "b_cpt");

  await withAdminSession(request(app)
    .post(`/api/auth/terminals/${spoofed.body.terminal.uuid}`)
    .send({ branchId: "b_sip", terminalName: "Still Cape Town Till" }))
    .expect(200);

  await withAdminSession(request(app)
    .get("/api/auth/terminals")
    )
    .expect(200)
    .expect((res) => {
      const terminal = res.body.terminals.find((item) => item.uuid === spoofed.body.terminal.uuid);
      assert.equal(terminal.branchId, "b_cpt");
      assert.equal(terminal.terminalName, "Still Cape Town Till");
    });
});

test("1g. device tokens cannot access admin management routes", async () => {
  await request(app)
    .get("/api/auth/terminals")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .expect(401);

  await request(app)
    .post("/api/auth/users")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ id: "blocked-user", name: "Blocked User", role: "Cashier", branchId: "b_sip", pin: "9991" })
    .expect(401);

  await request(app)
    .post("/api/ai/ask")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ messages: [{ role: "user", content: "sales today" }] })
    .expect(401);

  await request(app)
    .get("/api/reconcile/oversell")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .expect(401);

  await request(app)
    .post("/api/whatsapp/commands/test")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ from: "+15550101", text: "today's sales" })
    .expect(401);
});

test("1h. environment status is read-only and runtime switching is disabled", async () => {
  const publicRes = await request(app).get("/api/environment/public").expect(200);
  assert.deepEqual(Object.keys(publicRes.body).sort(), ["label", "mode"]);
  assert.match(publicRes.body.mode, /^(live|test)$/);
  assert.match(publicRes.body.label, /^(LIVE MODE|TEST MODE)$/);

  await request(app)
    .post("/api/environment/switch")
    .send({ mode: "live", confirmation: "LIVE" })
    .expect(404);
});
test("1d. terminal sync cannot submit transactions for a different branch", async () => {
  await withTerminalAuth(request(app).post("/api/sync/push"), state.terminal)
    .send({
      events: [{
        id: "inv-cross-branch-rejected",
        type: "invoice",
        branchId: "b_cpt",
        clientTs: 1100,
        payload: { branchId: "b_cpt", totalCents: 1000 },
      }],
    })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.reason, "terminal_branch_mismatch");
    });
});

test("1e. branch-bound bearer devices cannot spoof transaction branches", async () => {
  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({
      events: [{
        id: "inv-bearer-cross-branch-rejected",
        type: "invoice",
        branchId: "b_cpt",
        clientTs: 1150,
        payload: { branchId: "b_cpt", totalCents: 1000 },
      }],
    })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.reason, "terminal_branch_mismatch");
    });
});

test("1f. registered cashier terminals cannot mutate privileged records through sync", async () => {
  await withTerminalAuth(request(app).post("/api/sync/push"), state.terminal)
    .send({
      events: [
        { id: "terminal-user-write-rejected", type: "user", updatedAt: 1200, payload: { name: "Injected User" } },
        { id: "terminal-setting-write-rejected", type: "setting", updatedAt: 1201, payload: { key: "danger", value: true } },
        { id: "terminal-day-close-rejected", type: "endOfDay", branchId: "b_sip", clientTs: 1202, payload: { branchId: "b_sip" } },
      ],
    })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.deepEqual(res.body.rejected.map((item) => item.reason), [
        "terminal_write_not_allowed",
        "terminal_write_not_allowed",
        "terminal_write_not_allowed",
      ]);
    });
});

test("2. pushes an invoice event from device A to /api/sync/push", async () => {
  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [state.invoice] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, ["inv-001"]);
      assert.equal(res.body.rejected.length, 0);
      assert.ok(res.body.serverTs["inv-001"]);
      assert.match(res.body.invoiceNumbers["inv-001"], /^RCP-SIP-\d{6}$/);
      state.assignedInvoiceNumber = res.body.invoiceNumbers["inv-001"];
    });
});

test("14. disabled and revoked terminals cannot authenticate", async () => {
  await withAdminSession(request(app)
    .post(`/api/auth/terminals/${state.terminal.uuid}`)
    .send({ action: "disable" }))
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("X-Terminal-UUID", state.terminal.uuid)
    .set("X-Terminal-Secret", state.terminal.secret)
    .expect(401);

  await withAdminSession(request(app)
    .post(`/api/auth/terminals/${state.terminal.uuid}`)
    .send({ action: "activate" }))
    .expect(200);

  await withAdminSession(request(app)
    .post(`/api/auth/terminals/${state.terminal.uuid}`)
    .send({ action: "revoke" }))
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("X-Terminal-UUID", state.terminal.uuid)
    .set("X-Terminal-Secret", state.terminal.secret)
    .expect(401);
});

test("3. pulls from device B via /api/sync/pull and receives the invoice", async () => {
  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const pulled = res.body.events.filter((event) => event.id === "inv-001");
      assert.equal(pulled.length, 1);
      assert.equal(pulled[0].type, "invoice");
      assert.equal(pulled[0].payload.number, state.assignedInvoiceNumber);
      assert.equal(pulled[0].payload.invoiceSequence, 1);
      assert.equal(pulled[0].payload.total, state.invoice.payload.total);
      assert.equal(pulled[0].payload.lineCount, state.invoice.payload.lineCount);
    });
});

test("3a. a cloud snapshot returns the complete authorised branch baseline in one response", async () => {
  await request(app)
    .get("/api/sync/snapshot")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      assert.ok(Number(res.body.cursor) > 0);
      const invoice = res.body.events.find((event) => event.id === "inv-001");
      assert.ok(invoice);
      assert.equal(invoice.type, "invoice");
      assert.equal(invoice.payload.number, state.assignedInvoiceNumber);
    });
});

test("4. pushing the same event again is idempotent with no duplicate", async () => {
  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [state.invoice] })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.invoiceNumbers["inv-001"], state.assignedInvoiceNumber);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const pulled = res.body.events.filter((event) => event.id === "inv-001");
      assert.equal(pulled.length, 1);
  });
});

test("4a. cashier invoice void requests require management approval and sync to terminals", async () => {
  const voidRequest = {
    id: "void-request-inv-001",
    type: "invoiceVoidRequest",
    branchId: "b_sip",
    clientTs: 1100,
    payload: {
      invoiceId: state.invoice.id,
      reason: "Customer cancelled the order",
      cashierName: "Test Cashier",
    },
  };
  const voidDecision = {
    id: "void-decision-inv-001",
    type: "invoiceVoidDecision",
    branchId: "b_sip",
    clientTs: 1200,
    payload: {
      invoiceId: state.invoice.id,
      requestId: voidRequest.id,
      decision: "approved",
      note: "Cancellation verified",
    },
  };

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [voidRequest] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, [voidRequest.id]);
      assert.equal(res.body.rejected.length, 0);
    });

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [voidDecision] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.id, voidDecision.id);
      assert.equal(res.body.rejected[0]?.reason, "terminal_write_not_allowed");
    });

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [voidDecision] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, [voidDecision.id]);
      assert.equal(res.body.rejected.length, 0);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const requestEvent = res.body.events.find((event) => event.id === voidRequest.id);
      const decisionEvent = res.body.events.find((event) => event.id === voidDecision.id);
      assert.equal(requestEvent?.payload?.status, "pending");
      assert.equal(requestEvent?.payload?.reason, voidRequest.payload.reason);
      assert.equal(decisionEvent?.payload?.decision, "approved");
      assert.equal(decisionEvent?.payload?.requestId, voidRequest.id);
      assert.equal(decisionEvent?.payload?.decidedBy, "admin-owner");
    });
});

test("4b. cashier stock transfer requests require management approval", async () => {
  const transferRequest = {
    id: "transfer-request-001",
    type: "stockTransferRequest",
    branchId: "b_sip",
    clientTs: 1300,
    payload: {
      fromBranchId: "b_sip",
      toBranchId: "b_cpt",
      cashierId: "cashier-001",
      cashierName: "Test Cashier",
      note: "Move stock requested at the shop",
      items: [{ productId: "prod-two-device-001", productName: "Test product", sku: "TEST-001", qty: 2 }],
    },
  };
  const transferDecision = {
    id: "transfer-decision-001",
    type: "stockTransferDecision",
    branchId: "b_sip",
    clientTs: 1400,
    payload: {
      requestId: transferRequest.id,
      decision: "approved",
      transferId: "approved-transfer-001",
    },
  };

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [transferRequest] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, [transferRequest.id]);
      assert.equal(res.body.rejected.length, 0);
    });

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [transferDecision] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.reason, "terminal_write_not_allowed");
    });

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [transferDecision] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, [transferDecision.id]);
      assert.equal(res.body.rejected.length, 0);
    });

  const approvedTransferEvents = [
    {
      id: "approved-transfer-001",
      type: "borrowing",
      branchId: "b_sip",
      clientTs: 1410,
      payload: {
        cashierRequestId: transferRequest.id,
        fromBranchId: "b_sip",
        toBranchId: "b_cpt",
        items: transferRequest.payload.items,
      },
    },
    {
      id: "approved-transfer-source-movement-001",
      type: "stockMovement",
      branchId: "b_sip",
      clientTs: 1411,
      payload: { transferRequestId: transferRequest.id, transferId: "approved-transfer-001", productId: "prod-two-device-001", qty: -2 },
    },
    {
      id: "approved-transfer-destination-movement-001",
      type: "stockMovement",
      branchId: "b_cpt",
      clientTs: 1412,
      payload: { transferRequestId: transferRequest.id, transferId: "approved-transfer-001", productId: "prod-two-device-001", qty: 2 },
    },
  ];

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: approvedTransferEvents })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, approvedTransferEvents.map((event) => event.id));
      assert.equal(res.body.rejected.length, 0);
    });

  const duplicateApprovalEvents = [
    {
      id: "transfer-decision-duplicate-001",
      type: "stockTransferDecision",
      branchId: "b_sip",
      clientTs: 1420,
      payload: { requestId: transferRequest.id, decision: "approved", transferId: "duplicate-transfer-001" },
    },
    {
      id: "duplicate-transfer-001",
      type: "borrowing",
      branchId: "b_sip",
      clientTs: 1421,
      payload: { cashierRequestId: transferRequest.id, fromBranchId: "b_sip", toBranchId: "b_cpt", items: transferRequest.payload.items },
    },
    {
      id: "duplicate-transfer-source-movement-001",
      type: "stockMovement",
      branchId: "b_sip",
      clientTs: 1422,
      payload: { transferRequestId: transferRequest.id, transferId: "duplicate-transfer-001", productId: "prod-two-device-001", qty: -2 },
    },
    {
      id: "duplicate-transfer-destination-movement-001",
      type: "stockMovement",
      branchId: "b_cpt",
      clientTs: 1423,
      payload: { transferRequestId: transferRequest.id, transferId: "duplicate-transfer-001", productId: "prod-two-device-001", qty: 2 },
    },
  ];

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: duplicateApprovalEvents })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.accepted.length, 0);
      assert.deepEqual(res.body.rejected.map((entry) => entry.reason), [
        "transfer_request_already_decided",
        "transfer_request_transfer_conflict",
        "transfer_request_transfer_conflict",
        "transfer_request_transfer_conflict",
      ]);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const requestEvent = res.body.events.find((event) => event.id === transferRequest.id);
      const decisionEvent = res.body.events.find((event) => event.id === transferDecision.id);
      assert.equal(requestEvent?.payload?.status, "pending");
      assert.equal(requestEvent?.payload?.fromBranchId, "b_sip");
      assert.equal(requestEvent?.payload?.toBranchId, "b_cpt");
      assert.equal(requestEvent?.payload?.items?.[0]?.qty, 2);
      assert.equal(decisionEvent?.payload?.decision, "approved");
      assert.equal(decisionEvent?.payload?.requestId, transferRequest.id);
      assert.equal(decisionEvent?.payload?.decidedBy, "admin-owner");
      assert.equal(decisionEvent?.branchId, "b_sip");
      assert.equal(res.body.events.filter((event) => event.type === "borrowing" && event.payload?.cashierRequestId === transferRequest.id).length, 1);
      // A branch-bound device sees its source movement; the destination
      // movement is delivered only to the Cape Town branch.
      assert.equal(res.body.events.filter((event) => event.type === "stockMovement" && event.payload?.transferRequestId === transferRequest.id).length, 1);
    });
});

test("1ad. supervisors cannot create or replace an administrator account", async () => {
  await request(app)
    .post("/api/auth/users")
    .set("X-Session-Token", state.supervisorSessionToken)
    .send({
      id: "admin",
      name: "Unauthorized Admin",
      role: "Admin",
      email: "unauthorized.admin@example.com",
      password: "Unauthorized@123",
    })
    .expect(403)
    .expect({ error: "admin_account_management_requires_owner_or_admin" });
});

test("1ae. a branch-bound manager cannot sync another branch's records", async () => {
  const managerLogin = await request(app)
    .post("/api/auth/login")
    .send({ identifier: "manager.cape@example.com", password: "Manager@123" })
    .expect(200);
  const managerToken = managerLogin.body.sessionToken;

  await request(app)
    .post("/api/sync/push")
    .set("X-Session-Token", managerToken)
    .send({
      events: [{
        id: "manager-cross-branch-customer",
        type: "customer",
        branchId: "b_sip",
        updatedAt: 10001,
        payload: { name: "Should not be written", branchId: "b_sip" },
      }],
    })
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0]?.reason, "terminal_branch_mismatch"));

  await request(app)
    .post("/api/sync/push")
    .set("X-Session-Token", managerToken)
    .send({
      events: [{
        id: "manager-own-branch-customer",
        type: "customer",
        branchId: "b_cpt",
        updatedAt: 10002,
        payload: { name: "Cape Town customer", branchId: "b_cpt" },
      }],
    })
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes("manager-own-branch-customer")));

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("X-Session-Token", managerToken)
    .expect(200)
    .expect((res) => {
      for (const item of res.body.events) {
        const sharedRecord = !item.branchId && ["product", "expenseCategory"].includes(item.type);
        assert.ok(item.branchId === "b_cpt" || (item.type === "branch" && item.id === "b_cpt") || sharedRecord);
      }
    });

  const { rows: [original] } = await pool.query("SELECT branch_id FROM records WHERE type = 'branch' AND id = 'b_cpt'");
  const ts = Date.now();
  if (!original) {
    await pool.query(
      "INSERT INTO records (id, type, branch_id, updated_at, server_ts, payload) VALUES ('b_cpt', 'branch', 'b_sip', $1, $1, $2)",
      [ts, { name: "Cape Town" }]
    );
  } else {
    await pool.query("UPDATE records SET branch_id = 'b_sip' WHERE type = 'branch' AND id = 'b_cpt'");
  }
  try {
    await pool.query(
      "INSERT INTO records (id, type, branch_id, updated_at, server_ts, payload) VALUES ('manager-scope-other-branch', 'branch', 'b_cpt', $1, $1, $2)",
      [ts, { name: "Other branch" }]
    );
    await request(app).get("/api/sync/snapshot").set("X-Session-Token", managerToken).expect(200)
      .expect(({ body }) => {
        assert.deepEqual(body.events.filter(({ type }) => type === "branch").map(({ id }) => id), ["b_cpt"]);
      });
  } finally {
    await pool.query("DELETE FROM records WHERE type = 'branch' AND id = 'manager-scope-other-branch'");
    if (original) {
      await pool.query("UPDATE records SET branch_id = $1 WHERE type = 'branch' AND id = 'b_cpt'", [original.branch_id]);
    } else {
      await pool.query("DELETE FROM records WHERE type = 'branch' AND id = 'b_cpt'");
    }
  }
});

test("5. two devices sync a complete transaction sale across invoice, payment, and stock movement", async () => {
  const saleEvents = [
    {
      id: "inv-two-device-001",
      type: "invoice",
      branchId: "b_sip",
      clientTs: 3000,
      payload: { totalCents: 120000, paidCents: 120000, customerId: null, lines: [{ productId: "prod-two-device-001", qty: 2, priceCents: 60000 }] },
    },
    {
      id: "pay-two-device-001",
      type: "payment",
      branchId: "b_sip",
      clientTs: 3001,
      payload: { invoiceId: "inv-two-device-001", method: "cash", amountCents: 120000 },
    },
    {
      id: "stock-two-device-001",
      type: "stockMovement",
      branchId: "b_sip",
      clientTs: 3002,
      payload: { productId: "prod-two-device-001", qty: -2, reason: "sale", invoiceId: "inv-two-device-001" },
    },
  ];

  const pushed = await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: saleEvents }))
    .expect(200);
  assert.deepEqual(pushed.body.accepted.sort(), saleEvents.map((event) => event.id).sort());

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const byId = new Map(res.body.events.map((event) => [event.id, event]));
      for (const event of saleEvents) {
        assert.ok(byId.has(event.id), `${event.id} should be pulled by device B`);
        assert.equal(byId.get(event.id).type, event.type);
      }
      const invoice = byId.get("inv-two-device-001");
      assert.deepEqual(invoice.payload.lines, saleEvents[0].payload.lines);
      assert.equal(invoice.payload.totalCents, saleEvents[0].payload.totalCents);
      assert.equal(invoice.payload.paidCents, saleEvents[0].payload.paidCents);
      assert.equal(invoice.payload.customerId, saleEvents[0].payload.customerId);
      assert.match(invoice.payload.number, /^RCP-SIP-\d{6}$/);
      assert.equal(invoice.payload.invoiceSequence, 2);

      assert.deepEqual(byId.get("pay-two-device-001").payload, saleEvents[1].payload);
      assert.deepEqual(byId.get("stock-two-device-001").payload, {
        ...saleEvents[2].payload,
        invoiceNumber: invoice.payload.number,
        reason: `Sale ${invoice.payload.number}`,
      });
    });
});

test("5aa. management invoice settlement events clear debt on every admin device", async () => {
  const invoiceId = "inv-settlement-event-001";
  const invoice = {
    id: invoiceId,
    type: "invoice",
    branchId: "b_sip",
    clientTs: 4000,
    payload: { totalCents: 87500, paidCents: 0, status: "debt", customerName: "Settlement Test", ts: Date.now() - (31 * 24 * 60 * 60 * 1000) },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [invoice] })
    .expect(200);

  const settlement = {
    id: "invoiceSettlement:inv-settlement-event-001:5000",
    type: "invoiceSettlement",
    branchId: "b_sip",
    clientTs: 5000,
    payload: { invoiceId, branchId: "b_sip", paidCents: 87500, status: "paid", carriedOver: false },
  };
  const payrollPayment = {
    id: "pay-settlement-event-001",
    type: "payment",
    branchId: "b_sip",
    clientTs: 5000,
    payload: { invoiceId, orderId: invoiceId, branchId: "b_sip", amountCents: 87500, method: "payroll", status: "captured" },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [payrollPayment, settlement] })
    .expect(200)
    .expect((res) => {
      assert.ok(res.body.accepted.includes(payrollPayment.id));
      assert.ok(res.body.accepted.includes(settlement.id));
    });

  await withAdminSession(request(app).get("/api/sync/pull?since=0"))
    .expect(200)
    .expect((res) => {
      const received = res.body.events.find((event) => event.id === settlement.id);
      assert.ok(received);
      assert.equal(received.type, "invoiceSettlement");
      assert.equal(received.payload.invoiceId, invoiceId);
      assert.equal(received.payload.paidCents, 87500);
      assert.equal(res.body.events.find((event) => event.id === payrollPayment.id)?.payload.method, "payroll");
    });
});

test("5a. admin stock corrections retain their audit details across devices", async () => {
  const correction = {
    id: "stock-correction-admin-001",
    type: "stockMovement",
    branchId: "b_sip",
    clientTs: 3100,
    payload: {
      productId: "prod-stock-correction-001",
      qty: 3,
      mode: "correction",
      reason: "Stock correction - Incorrect quantity entered - opening stock was keyed wrongly",
      correctionReason: "Incorrect quantity entered",
      correctionNote: "opening stock was keyed wrongly",
      previousQty: 0,
      correctedQty: 3,
      correctedBy: "Admin Owner",
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [correction] })
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(correction.id)));

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const stored = res.body.events.find((event) => event.id === correction.id);
      assert.ok(stored, "the correction should reach another device");
      assert.equal(stored.type, "stockMovement");
      assert.equal(stored.branchId, correction.branchId);
      assert.deepEqual(stored.payload, { ...correction.payload, stockBaseQty: 0 });
    });
});

test("5b. Cape Town terminal invoice reaches admin sync feed", async () => {
  const capeTownTerminal = await activateTestTerminal("Cape Town Till", "b_cpt");
  const saleEvents = [
    {
      id: "inv-cpt-terminal-001",
      type: "invoice",
      branchId: "b_cpt",
      clientTs: 3200,
      payload: {
        id: "inv-cpt-terminal-001",
        number: "RCP-B_CPT-001",
        branchId: "b_cpt",
        cashierId: "cashier-cpt-001",
        cashier: "Cape Town Cashier",
        customerName: "Walk-in",
        totalCents: 35000,
        paidCents: 0,
        status: "open",
        carriedOver: false,
        items: [{ productId: "prod-cpt-001", name: "Cape Product", qty: 1, priceCents: 35000 }],
      },
    },
    {
      id: "stock-cpt-terminal-001",
      type: "stockMovement",
      branchId: "b_cpt",
      clientTs: 3201,
      payload: { productId: "prod-cpt-001", branchId: "b_cpt", qty: -1, invoiceId: "inv-cpt-terminal-001", reason: "Sale RCP-B_CPT-001" },
    },
  ];

  const pushed = await withTerminalAuth(request(app).post("/api/sync/push"), capeTownTerminal)
    .send({ events: saleEvents, atomicCheckout: true })
    .expect(200);

  assert.deepEqual(pushed.body.accepted.sort(), saleEvents.map((event) => event.id).sort());
  assert.equal(pushed.body.rejected.length, 0);
  assert.equal(pushed.body.invoiceNumbers["inv-cpt-terminal-001"], "RCP-CPT-000001");

  const retried = await withTerminalAuth(request(app).post("/api/sync/push"), capeTownTerminal)
    .send({ events: saleEvents, atomicCheckout: true }).expect(200);
  assert.deepEqual(retried.body.invoiceNumbers, pushed.body.invoiceNumbers);
  assert.deepEqual(retried.body.serverTs, pushed.body.serverTs);

  const catalogue = await withTerminalAuth(request(app).get("/api/sync/catalog"), capeTownTerminal).expect(200);
  await withTerminalAuth(request(app).get("/api/sync/catalog?version=" + catalogue.body.version), capeTownTerminal)
    .expect(200).expect(({ body }) => {
      assert.equal(body.unchanged, true);
      assert.equal(body.products, undefined);
    });

  await withAdminSession(request(app)
    .get("/api/sync/pull?since=0"))
    .expect(200)
    .expect((res) => {
      const invoice = res.body.events.find((event) => event.id === "inv-cpt-terminal-001");
      const movement = res.body.events.find((event) => event.id === "stock-cpt-terminal-001");
      assert.ok(invoice, "admin sync feed should include the Cape Town invoice");
      assert.ok(movement, "admin sync feed should include the Cape Town stock movement");
      assert.equal(invoice.branchId, "b_cpt");
      assert.equal(invoice.payload.branchId, "b_cpt");
      assert.equal(invoice.payload.number, "RCP-CPT-000001");
      assert.equal(invoice.payload.invoiceSequence, 1);
    });
});

test("6. product record last-write-wins keeps newer updatedAt and ignores older", async () => {
  const newerProduct = {
    id: "prod-001",
    type: "product",
    branchId: "b_sip",
    updatedAt: 2000,
    payload: { name: "Coffee", price: 5 },
  };
  const olderProduct = {
    id: "prod-001",
    type: "product",
    branchId: "b_sip",
    updatedAt: 1500,
    payload: { name: "Coffee", price: 1 },
  };

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [newerProduct] })
    .expect(200);

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [olderProduct] })
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const products = res.body.events.filter((event) => event.id === "prod-001" && event.type === "product");
      assert.equal(products.length, 1);
      assert.equal(products[0].updatedAt, 2000);
      assert.deepEqual(products[0].payload, newerProduct.payload);
  });
});

test("6a. a rejected event does not abort later product writes in the same push batch", async () => {
  const rejectedEvent = {
    id: "invalid-event-before-product",
    type: "invoice",
    branchId: "b_sip",
    clientTs: "not-a-number",
    payload: { number: "INVALID" },
  };
  const validProduct = {
    id: "prod-after-rejected-event",
    type: "product",
    branchId: "b_sip",
    updatedAt: 2050,
    payload: {
      name: "Batch Recovery Product",
      sku: "BATCHREC001",
      barcode: "BATCHREC001",
      costCents: 1000,
      priceCents: 1500,
    },
  };

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [rejectedEvent, validProduct] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, [validProduct.id]);
      assert.ok(res.body.rejected.some((event) => event.id === rejectedEvent.id));
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const product = res.body.events.find(
        (event) => event.id === validProduct.id && event.type === "product"
      );
      assert.ok(product, "the product after a rejected event should still reach another terminal");
      assert.equal(product.payload.priceCents, 1500);
  });
});

test("6aa. an approved expense replaces the earlier pending state on every device", async () => {
  const pendingExpense = {
    id: "expense-approval-sync-001",
    type: "expense",
    branchId: "b_sip",
    clientTs: 2100,
    payload: {
      amountCents: 80000,
      category: "Utilities",
      status: "pending",
      enteredBy: "Cashier",
    },
  };
  const approvedExpense = {
    ...pendingExpense,
    updatedAt: 2200,
    payload: {
      ...pendingExpense.payload,
      status: "approved",
      approvedBy: "Supervisor",
      approvedAt: 2200,
    },
  };
  delete approvedExpense.clientTs;

  // Simulate the append-only storage used by already-installed cashier builds.
  await pool.query(
    `INSERT INTO events
      (id, type, branch_id, device_id, client_ts, server_ts, payload)
     VALUES ($1, 'expense', $2, NULL, $3, $4, $5)`,
    [
      pendingExpense.id,
      pendingExpense.branchId,
      pendingExpense.clientTs,
      pendingExpense.clientTs,
      pendingExpense.payload,
    ]
  );

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [approvedExpense] })
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const expenses = res.body.events.filter(
        (event) => event.id === approvedExpense.id && event.type === "expense"
      );
      assert.equal(expenses.length, 1);
      assert.equal(expenses[0].updatedAt, approvedExpense.updatedAt);
      assert.equal(expenses[0].payload.status, "approved");
      assert.equal(expenses[0].payload.approvedBy, "Supervisor");
    });

  const legacyRows = await pool.query(
    "SELECT id FROM events WHERE id = $1 AND type = 'expense'",
    [approvedExpense.id]
  );
  assert.equal(legacyRows.rows.length, 0);
});

test("6b. product records are shared globally by SKU and duplicate pushes tombstone the extra id", async () => {
  const sipProduct = {
    id: "prod-global-sip",
    type: "product",
    branchId: "b_sip",
    updatedAt: 2100,
    payload: {
      branchId: "b_sip",
      name: "Shared Gin",
      sku: "GIN001",
      barcode: "SGIN001",
      barcodeCatalogId: "bc_shared_gin",
      category: "Gin",
      costCents: 48000,
      priceCents: 65000,
    },
  };
  const cptProduct = {
    id: "prod-global-cpt",
    type: "product",
    branchId: "b_cpt",
    updatedAt: 2200,
    payload: {
      branchId: "b_cpt",
      name: "Shared Gin",
      sku: "GIN001",
      barcode: "SGIN001",
      barcodeCatalogId: "bc_shared_gin",
      category: "Gin",
      costCents: 48000,
      priceCents: 72000,
    },
  };
  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [sipProduct, cptProduct] })
    .expect(200);

  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({
      events: [{
        ...sipProduct,
        updatedAt: 2300,
        payload: {
          ...sipProduct.payload,
          name: "Shared Gin Updated",
          costCents: 51000,
          priceCents: 66000,
        },
      }],
    })
    .expect(200);

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const active = res.body.events.filter((event) => event.type === "product" && !event.deleted && event.payload?.sku === "GIN001");
      assert.equal(active.length, 1);
      assert.equal(active[0].id, "prod-global-sip");
      assert.equal(active[0].branchId, null);
      assert.equal(active[0].payload.name, "Shared Gin Updated");
      assert.equal(active[0].payload.costCents, 51000);
      assert.equal(active[0].payload.priceCents, 66000);
      assert.equal(active[0].payload.branchId, undefined);

      const tombstone = res.body.events.find((event) => event.id === "prod-global-cpt" && event.type === "product");
      assert.ok(tombstone);
      assert.equal(tombstone.deleted, true);
      assert.equal(tombstone.payload.dedupedInto, "prod-global-sip");
    });
});

test("6c. catalog prefers newer admin edits over older complete product rows", () => {
  const olderComplete = {
    id: "product-old",
    serverTs: 100,
    updatedAt: 100,
    payload: {
      sku: "SIP-SYNC-PRICE",
      name: "Sync Price Product",
      priceCents: 180000,
      costCents: 120000,
      image: "https://example.test/product.png",
    },
  };
  const newerAdminEdit = {
    id: "product-new",
    serverTs: 200,
    updatedAt: 200,
    payload: {
      sku: "SIP-SYNC-PRICE",
      name: "Sync Price Product",
      priceCents: 0,
    },
  };

  assert.equal(preferCatalogRecord(olderComplete, newerAdminEdit), newerAdminEdit);
  assert.equal(preferCatalogRecord(newerAdminEdit, olderComplete), newerAdminEdit);
});

test("6d. admin branch pricing changes reach the activated cashier catalog", async () => {
  const terminal = await activateTestTerminal("Admin Catalog Sync Till");
  const product = {
    id: "prod-admin-catalog-sync",
    type: "product",
    branchId: "b_sip",
    updatedAt: 7100,
    payload: {
      name: "Admin Catalog Sync Product",
      sku: "ADMIN-SYNC-001",
      barcode: "ADMIN-SYNC-001",
      category: "Spirits",
      costCents: 0,
      priceCents: 0,
    },
  };
  const branchProduct = {
    id: "branch-product-admin-catalog-sync",
    type: "branchProducts",
    branchId: "b_sip",
    updatedAt: 7101,
    payload: {
      branchId: "b_sip",
      productId: product.id,
      sku: product.payload.sku,
      sellingPriceCents: 225000,
      movingAverageCostCents: 150000,
      stockQty: 7,
    },
  };

  const beforeVersion = await withTerminalAuth(
    request(app).get("/api/sync/version"),
    terminal,
  ).expect(200);

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [product, branchProduct] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected));
      assert.deepEqual(res.body.accepted, [product.id, branchProduct.id]);
    });

  const afterVersion = await withTerminalAuth(
    request(app).get("/api/sync/version"),
    terminal,
  ).expect(200);
  assert.ok(
    afterVersion.body.version > beforeVersion.body.version,
    "admin catalog writes must notify connected cashier terminals",
  );

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      const synced = res.body.products.find((item) => item.sku === product.payload.sku);
      assert.ok(synced, "admin-created product must appear in the cashier catalog");
      assert.equal(synced.priceCents, 225000, JSON.stringify(synced));
      assert.equal(synced.costCents, 150000, JSON.stringify(synced));
      assert.equal(synced.stockQty, 7, JSON.stringify(synced));
    });

  const changedBranchProduct = {
    ...branchProduct,
    updatedAt: 7200,
    payload: {
      ...branchProduct.payload,
      sellingPriceCents: 240000,
      movingAverageCostCents: 155000,
    },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [changedBranchProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [changedBranchProduct.id]));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      const synced = res.body.products.find((item) => item.sku === product.payload.sku);
      assert.equal(synced.priceCents, 240000);
      assert.equal(synced.costCents, 155000);
    });

  const receivedPurchase = {
    id: "purchase-admin-catalog-sync",
    type: "purchase",
    branchId: "b_sip",
    updatedAt: 7300,
    payload: {
      branchId: "b_sip",
      status: "received",
      items: [{ productId: product.id, quantity: 20 }],
    },
  };
  const receivedStock = {
    id: "movement-admin-catalog-sync",
    type: "stockMovement",
    branchId: "b_sip",
    updatedAt: 7301,
    payload: {
      branchId: "b_sip",
      productId: product.id,
      qty: 20,
      reason: "Purchase received",
    },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [receivedPurchase, receivedStock] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected)));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      const synced = res.body.products.find((item) => item.sku === product.payload.sku);
      assert.equal(synced.stockQty, 20, "purchase document must not duplicate its stock movement");
    });

  await withTerminalAuth(request(app).post("/api/sync/push"), terminal)
    .send({ events: [{ ...changedBranchProduct, id: "terminal-forbidden-branch-price" }] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.reason, "terminal_write_not_allowed");
    });
});

test("6da. the first terminal count retains a legacy opening stock baseline and is visible to every terminal", async () => {
  const terminal = await activateTestTerminal("Count Baseline Till");
  const productId = "prod-terminal-count-baseline";
  const product = {
    id: productId,
    type: "product",
    branchId: "b_sip",
    updatedAt: Date.now(),
    payload: {
      name: "Terminal Count Baseline Product",
      sku: "COUNT-BASELINE-001",
      barcode: "COUNT-BASELINE-001",
      category: "Spirits",
      priceCents: 15000,
      costCents: 9000,
    },
  };
  const branchProduct = {
    id: "branch-product-terminal-count-baseline",
    type: "branchProduct",
    branchId: "b_sip",
    updatedAt: product.updatedAt + 1,
    payload: { branchId: "b_sip", productId, stockQty: 20 },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [product, branchProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected)));

  const firstCount = {
    id: "movement-terminal-count-baseline-one",
    type: "stockMovement",
    branchId: "b_sip",
    clientTs: product.updatedAt + 2,
    payload: {
      branchId: "b_sip",
      productId,
      qty: 3,
      mode: "count",
      previousQty: 20,
      correctedQty: 23,
      countedAt: product.updatedAt + 2,
      source: "cashier_terminal",
    },
  };
  const countLog = {
    id: "count-log-terminal-count-baseline-one",
    type: "countLog",
    branchId: "b_sip",
    clientTs: product.updatedAt + 2,
    payload: {
      branchId: "b_sip",
      productId,
      expectedQty: 20,
      countedQty: 23,
      varianceQty: 3,
      countedAt: product.updatedAt + 2,
      approvedAt: product.updatedAt + 2,
      source: "cashier_terminal",
    },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [firstCount, countLog] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected)));

  const storedMovement = await pool.query("SELECT payload FROM events WHERE id = $1", [firstCount.id]);
  assert.equal(storedMovement.rows[0].payload.stockBaseQty, 20);
  const storedCountLog = await pool.query("SELECT payload FROM events WHERE id = $1", [countLog.id]);
  assert.equal(storedCountLog.rows[0].payload.countedAt, product.updatedAt + 2);

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      const synced = res.body.products.find((item) => item.id === productId);
      assert.equal(synced?.stockQty, 23, JSON.stringify(synced));
    });

  const secondCount = {
    ...firstCount,
    id: "movement-terminal-count-baseline-two",
    clientTs: product.updatedAt + 3,
    payload: {
      ...firstCount.payload,
      qty: -2,
      previousQty: 23,
      correctedQty: 21,
      countedAt: product.updatedAt + 3,
    },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [secondCount] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected)));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      const synced = res.body.products.find((item) => item.id === productId);
      assert.equal(synced?.stockQty, 21, JSON.stringify(synced));
    });
});

test("6daa. disabled products disappear from cashier catalog and barcode lookup until enabled", async () => {
  const terminal = await activateTestTerminal("Product Status Till", "b_sip");
  const productId = "prod-status-toggle";
  const barcode = "STATUS-TOGGLE-001";
  const created = await withTerminalAuth(request(app).post("/api/barcodes/products"), terminal)
    .send({
      id: productId,
      branchId: "b_sip",
      barcode,
      name: "Status Toggle Product",
      sku: barcode,
      category: "Spirits",
      sellingPrice: 250,
      costPrice: 150,
      stock: 4,
      status: "active",
    })
    .expect(200);

  const baseProduct = {
    id: productId,
    type: "product",
    branchId: "b_sip",
    updatedAt: Date.now(),
    payload: {
      branchId: "b_sip",
      name: "Status Toggle Product",
      sku: barcode,
      barcode,
      barcodeCatalogId: created.body.barcodeCatalog.id,
      category: "Spirits",
      priceCents: 25000,
      costCents: 15000,
      stockQty: 4,
      status: "active",
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [baseProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [productId]));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => assert.ok(res.body.products.some((product) => product.id === productId)));
  await withTerminalAuth(request(app).post("/api/barcodes/resolve"), terminal)
    .send({ barcode })
    .expect(200)
    .expect((res) => assert.equal(res.body.available, true));

  const disabledProduct = {
    ...baseProduct,
    updatedAt: baseProduct.updatedAt + 1,
    payload: { ...baseProduct.payload, status: "disabled", enabled: false, active: false },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [disabledProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [productId]));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => assert.equal(res.body.products.some((product) => product.id === productId), false));
  await withTerminalAuth(request(app).post("/api/barcodes/resolve"), terminal)
    .send({ barcode })
    .expect(200)
    .expect((res) => assert.equal(res.body.available, false));

  const enabledProduct = {
    ...baseProduct,
    updatedAt: baseProduct.updatedAt + 2,
    payload: { ...baseProduct.payload, status: "active", enabled: true, active: true },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [enabledProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [productId]));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => assert.ok(res.body.products.some((product) => product.id === productId)));
  await withTerminalAuth(request(app).post("/api/barcodes/resolve"), terminal)
    .send({ barcode })
    .expect(200)
    .expect((res) => assert.equal(res.body.available, true));
});

test("6da. cashier catalog carries the latest branch End of Day boundary", async () => {
  const terminal = await activateTestTerminal("End of Day Catalog Till", "b_sip");
  const closedAt = Date.now() - 250;
  const periodStartedAt = closedAt - 5000;
  const closedInvoice = {
    id: `invoice-before-eod-${closedAt}`,
    type: "invoice",
    branchId: "b_sip",
    clientTs: closedAt - 1000,
    payload: {
      branchId: "b_sip",
      cashierId: "cashier-eod-test",
      cashierName: "End Day Cashier",
      customerName: "Carry Over Customer",
      totalCents: 2500,
      paidCents: 0,
      ts: closedAt - 1000,
    },
  };
  const closeEvent = {
    id: `eod-catalog-${closedAt}`,
    type: "day_closed",
    branchId: "b_sip",
    clientTs: closedAt,
    payload: {
      branchId: "b_sip",
      eventType: "day_closed",
      businessDate: "2026-08-05",
      periodStartedAt,
      periodEndedAt: closedAt,
      closedAt,
      ts: closedAt,
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [closedInvoice, closeEvent] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected));
      assert.deepEqual(res.body.accepted, [closedInvoice.id, closeEvent.id]);
    });

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.dayClosedAt, closedAt);
      assert.deepEqual(res.body.businessDays, [{
        id: closeEvent.id,
        branchId: "b_sip",
        businessDate: "2026-08-05",
        startedAt: periodStartedAt,
        endedAt: closedAt,
        closedAt,
      }]);
      assert.ok(res.body.carriedOverInvoiceIds.includes(closedInvoice.id));
    });

  const settingsClosedAt = closedAt + 100;
  const settingsRecord = {
    id: `settings-eod-catalog-${closedAt}`,
    type: "settings",
    updatedAt: settingsClosedAt,
    payload: {
      lastEndDayByBranch: { b_sip: settingsClosedAt },
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [settingsRecord] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected));
      assert.deepEqual(res.body.accepted, [settingsRecord.id]);
    });

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.dayClosedAt, settingsClosedAt);
    });
});

test("5aa. a purchase can receive stock once and stale corrections cannot overwrite newer stock", async () => {
  const branchId = "b_sip";
  const productId = "prod-stock-lock-001";
  const firstReceipt = {
    id: "purchase-stock-lock-first",
    type: "stockMovement",
    branchId,
    clientTs: 3110,
    payload: { productId, branchId, purchaseId: "purchase-stock-lock-a", qty: 23, reason: "Purchase Supplier" },
  };
  const laterReceipt = {
    id: "purchase-stock-lock-later",
    type: "stockMovement",
    branchId,
    clientTs: 3111,
    payload: { productId, branchId, purchaseId: "purchase-stock-lock-b", qty: 23, reason: "Purchase Supplier" },
  };
  const repeatedReceipt = {
    ...firstReceipt,
    id: "purchase-stock-lock-duplicate",
    clientTs: 3112,
  };
  const staleCorrection = {
    id: "purchase-stock-lock-stale-correction",
    type: "stockMovement",
    branchId,
    clientTs: 3113,
    payload: {
      productId,
      branchId,
      qty: 2,
      mode: "correction",
      reason: "Stock correction - Counted shelf stock",
      previousQty: 23,
      correctedQty: 25,
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [firstReceipt, laterReceipt] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted.sort(), [firstReceipt.id, laterReceipt.id].sort()));

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [repeatedReceipt, staleCorrection] })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.accepted.length, 0);
      assert.deepEqual(res.body.rejected.map((item) => [item.id, item.reason]).sort(), [
        [repeatedReceipt.id, "purchase_already_received"],
        [staleCorrection.id, "stock_quantity_changed_refresh_and_retry"],
      ].sort());
    });

  const stored = await pool.query("SELECT payload FROM events WHERE type = 'stockMovement' AND payload->>'productId' = $1", [productId]);
  assert.equal(stored.rows.reduce((sum, row) => sum + Number(row.payload.qty || 0), 0), 46);
});

test("6d1. cashier catalog exposes active transfer destination branches only", async () => {
  const terminal = await activateTestTerminal("Transfer destination catalog Till", "b_sip");
  const activeBranch = {
    id: "branch-catalog-transfer-destination",
    type: "branch",
    updatedAt: 7250,
    payload: { name: "Transfer Destination", location: "North", status: "active" },
  };
  const inactiveBranch = {
    id: "branch-catalog-transfer-inactive",
    type: "branch",
    updatedAt: 7251,
    payload: { name: "Closed Transfer Shop", status: "inactive" },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [activeBranch, inactiveBranch] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, [], JSON.stringify(res.body.rejected)));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => {
      assert.deepEqual(
        res.body.branches.find((branch) => branch.id === activeBranch.id),
        { id: activeBranch.id, name: "Transfer Destination", location: "North" },
      );
      assert.equal(
        res.body.branches.some((branch) => branch.id === inactiveBranch.id),
        false,
      );
    });
});

test("6db. legacy supervisor day-close events remain visible to current admin clients", async () => {
  const closedAt = Date.now();
  const legacyCloseId = `legacy-supervisor-eod-${closedAt}`;
  await pool.query(
    `INSERT INTO events (id, type, branch_id, device_id, client_ts, server_ts, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      legacyCloseId,
      "day_closed",
      "b_sip",
      null,
      closedAt,
      closedAt + 10000000,
      JSON.stringify({ branchId: "b_sip", closedBy: "Legacy Supervisor", closedAt, periodEndedAt: closedAt, ts: closedAt }),
    ]
  );

  await withAdminSession(request(app).get("/api/sync/pull?since=0"))
    .expect(200)
    .expect((res) => {
      const close = res.body.events.find((event) => event.id === legacyCloseId);
      assert.ok(close);
      assert.equal(close.type, "endOfDay");
      assert.equal(close.payload.closedBy, "Legacy Supervisor");
    });
});

test("6e. product branch maps isolate price and moving average cost by branch", async () => {
  const sipTerminal = await activateTestTerminal("Mapped Price SIP Till", "b_sip");
  const cptTerminal = await activateTestTerminal("Mapped Price CPT Till", "b_cpt");
  const product = {
    id: "prod-branch-map-sync",
    type: "product",
    updatedAt: 7300,
    payload: {
      name: "Branch Map Product",
      sku: "BRANCH-MAP-001",
      barcode: "BRANCH-MAP-001",
      category: "Spirits",
      priceCents: 0,
      costCents: 0,
      branchPrices: {
        b_sip: { priceCents: 225000 },
        b_cpt: { priceCents: 260000 },
      },
      branchCosts: {
        b_sip: { costCents: 150000 },
        b_cpt: { costCents: 175000 },
      },
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [product] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [product.id]));

  const expectBranchValues = async (terminal, priceCents, costCents) => {
    await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
      .expect(200)
      .expect((res) => {
        const synced = res.body.products.find((item) => item.sku === product.payload.sku);
        assert.ok(synced, "branch-mapped product must appear in the cashier catalog");
        assert.equal(synced.priceCents, priceCents, JSON.stringify(synced));
        assert.equal(synced.costCents, costCents, JSON.stringify(synced));
      });
  };

  await expectBranchValues(sipTerminal, 225000, 150000);
  await expectBranchValues(cptTerminal, 260000, 175000);

  const changedProduct = {
    ...product,
    updatedAt: 7400,
    payload: {
      name: product.payload.name,
      sku: product.payload.sku,
      barcode: product.payload.barcode,
      branchPrices: {
        b_sip: { priceCents: 240000 },
      },
      branchCosts: {
        b_sip: { costCents: 155000.123456 },
      },
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [changedProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [changedProduct.id]));

  await expectBranchValues(sipTerminal, 240000, 155000.123456);
  await expectBranchValues(cptTerminal, 260000, 175000);

  const storedRevision = await pool.query(
    `SELECT server_ts AS "serverTs"
       FROM records
      WHERE type = 'product' AND id = $1`,
    [product.id]
  );
  const phonePurchaseCostUpdate = {
    ...changedProduct,
    updatedAt: 7350,
    baseServerTs: Number(storedRevision.rows[0].serverTs),
    payload: {
      name: product.payload.name,
      sku: product.payload.sku,
      barcode: product.payload.barcode,
      branchCosts: {
        b_sip: { costCents: 156250.654321 },
      },
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [phonePurchaseCostUpdate] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [phonePurchaseCostUpdate.id]));

  await expectBranchValues(sipTerminal, 240000, 156250.654321);
  await expectBranchValues(cptTerminal, 260000, 175000);

  const branchOnlyProduct = {
    id: "prod-branch-authoritative-sync",
    type: "product",
    updatedAt: 7500,
    payload: {
      name: "Branch Authoritative Product",
      sku: "BRANCH-MAP-002",
      barcode: "BRANCH-MAP-002",
      priceCents: 999999,
      costCents: 888888,
      branchPrices: { b_sip: { priceCents: 310000 } },
      branchCosts: { b_sip: { costCents: 200000 } },
    },
  };

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [branchOnlyProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [branchOnlyProduct.id]));

  const expectAuthoritativeValues = async (terminal, priceCents, costCents, takeawayPriceCents) => {
    await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
      .expect(200)
      .expect((res) => {
        const synced = res.body.products.find((item) => item.sku === branchOnlyProduct.payload.sku);
        assert.ok(synced, "branch-authoritative product must appear in the cashier catalog");
        assert.equal(synced.priceCents, priceCents, JSON.stringify(synced));
        assert.equal(synced.costCents, costCents, JSON.stringify(synced));
        assert.equal(synced.takeawayPriceCents, takeawayPriceCents);
      });
  };

  await expectAuthoritativeValues(sipTerminal, 310000, 200000);
  await expectAuthoritativeValues(cptTerminal, 0, 0, 310000);

  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [{
    id: "shared-overlay-without-sip-price",
    type: "branchProduct",
    payload: { productId: branchOnlyProduct.id, branchPrices: { b_cpt: { priceCents: 290000 } } },
  }] }).expect(200);

  await withTerminalAuth(request(app).get("/api/sync/catalog"), cptTerminal).expect(200)
    .expect(({ body }) => assert.equal(body.products.find((item) => item.sku === branchOnlyProduct.payload.sku).takeawayPriceCents, 310000));
  await withAdminSession(request(app).get("/api/sync/takeaway-price-audit")).expect(200)
    .expect(({ body }) => {
      assert.ok(body.checked > 0);
      assert.ok(!body.missing.some((item) => item.sku === branchOnlyProduct.payload.sku));
    });
});

test("6f. Cape Town catalog restores a missing name without discarding the newer product record", async () => {
  const cptTerminal = await activateTestTerminal("Cape Town Named Product Till", "b_cpt");
  const olderComplete = {
    id: "prod-cpt-name-complete",
    type: "product",
    updatedAt: 7600,
    payload: {
      name: "Cape Town Named Product",
      sku: "CPT-NAME-001",
      barcode: "CPT-NAME-001",
      category: "Spirits",
      image: "https://example.test/cape-town-product.png",
      priceCents: 210000,
    },
  };
  const newerSparse = {
    id: "prod-cpt-name-sparse",
    type: "product",
    branchId: "b_cpt",
    updatedAt: 7700,
    payload: {
      sku: "CPT-NAME-001",
      barcode: "CPT-NAME-001",
      branchPrices: { b_cpt: { priceCents: 245000 } },
    },
  };
  const deletedOnly = {
    id: "prod-cpt-deleted-only",
    type: "product",
    updatedAt: 7650,
    payload: {
      name: "Deleted Cape Town Product",
      sku: "CPT-DELETED-001",
      barcode: "CPT-DELETED-001",
    },
  };

  try {
    for (const [product, deleted] of [[olderComplete, true], [newerSparse, false], [deletedOnly, true]]) {
      await pool.query(
        `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
         VALUES ($1, 'product', $2, NULL, $3, $3, $4, $5)`,
        [product.id, product.branchId || null, product.updatedAt, deleted, product.payload]
      );
    }

    const response = await withTerminalAuth(request(app).get("/api/sync/catalog"), cptTerminal)
      .expect(200);
    const synced = response.body.products.find((item) => item.sku === newerSparse.payload.sku);
    assert.ok(synced, "Cape Town product must appear in the cashier catalog");
    assert.equal(synced.id, newerSparse.id, "the newer product record must remain authoritative");
    assert.equal(synced.name, olderComplete.payload.name, JSON.stringify(synced));
    assert.equal(synced.priceCents, 245000, JSON.stringify(synced));
    assert.equal(
      response.body.products.some((item) => item.sku === deletedOnly.payload.sku),
      false,
      "a product with no active row must stay deleted"
    );
  } finally {
    await pool.query(
      "DELETE FROM records WHERE type = 'product' AND id = ANY($1::text[])",
      [[olderComplete.id, newerSparse.id, deletedOnly.id]]
    );
  }
});

test("6g. cashier catalog deduplicates repeated imports by SKU across catalog ids", async () => {
  const cptTerminal = await activateTestTerminal("Cape Town Duplicate SKU Till", "b_cpt");
  const olderComplete = {
    id: "prod-cpt-duplicate-complete",
    type: "product",
    updatedAt: 7800,
    payload: {
      name: "Cape Town Canonical Product",
      sku: "CPT-DUP-001",
      barcode: "CPT-DUP-001",
      barcodeCatalogId: "catalog-cpt-old",
      category: "Spirits",
      image: "https://example.test/cape-town-canonical.png",
      priceCents: 210000,
    },
  };
  const newerSparse = {
    id: "prod-cpt-duplicate-priced",
    type: "product",
    branchId: "b_cpt",
    updatedAt: 7900,
    payload: {
      sku: "CPT-DUP-001",
      barcode: "CPT-DUP-001",
      barcodeCatalogId: "catalog-cpt-new",
      branchPrices: { b_cpt: { priceCents: 255000 } },
    },
  };

  try {
    // Simulate legacy catalogue data created before global SKU uniqueness was enforced.
    await pool.query("DROP INDEX IF EXISTS records_product_sku_unique_idx");
    for (const product of [olderComplete, newerSparse]) {
      await pool.query(
        `INSERT INTO records (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
         VALUES ($1, 'product', $2, NULL, $3, $3, false, $4)`,
        [product.id, product.branchId || null, product.updatedAt, product.payload]
      );
    }

    const response = await withTerminalAuth(request(app).get("/api/sync/catalog"), cptTerminal)
      .expect(200);
    const matches = response.body.products.filter((item) => item.sku === newerSparse.payload.sku);
    assert.equal(matches.length, 1, JSON.stringify(matches));
    assert.equal(matches[0].id, newerSparse.id, "the newest branch record must remain authoritative");
    assert.equal(matches[0].name, olderComplete.payload.name, JSON.stringify(matches[0]));
    assert.equal(matches[0].priceCents, 255000, JSON.stringify(matches[0]));
  } finally {
    await pool.query(
      "DELETE FROM records WHERE type = 'product' AND id = ANY($1::text[])",
      [[olderComplete.id, newerSparse.id]]
    );
    await pool.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS records_product_sku_unique_idx
       ON records (lower((payload->>'sku')))
       WHERE type = 'product'
         AND deleted = false
         AND payload->>'sku' IS NOT NULL
         AND payload->>'sku' <> ''`
    );
  }
});

test("7. barcode catalog resolves by branch and reports unavailable branch products", async () => {
  await request(app)
    .post("/api/barcodes/products")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({
      id: "prod-bc-001",
      branchId: "b_sip",
      barcode: "3245990043300",
      name: "Hennessy VS 750ML",
      categoryId: "Spirits",
      costPrice: 4800,
      sellingPrice: 6500,
      stock: 12,
      reorderLevel: 4,
    })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.barcodeCatalog.barcode, "3245990043300");
      assert.equal(res.body.product.branchId, "b_sip");
      assert.equal(res.body.product.barcodeCatalogId, res.body.barcodeCatalog.id);
    });

  await request(app)
    .post("/api/barcodes/resolve")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ branchId: "b_sip", barcode: "3245990043300" })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.available, true);
      assert.equal(res.body.product.name, "Hennessy VS 750ML");
      assert.equal(res.body.product.sellingPrice, 6500);
      assert.equal(res.body.product.costPrice, 4800);
      assert.equal(res.body.product.stock, 12);
    });

  await request(app)
    .post("/api/barcodes/resolve")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ branchId: "b_cpt", barcode: "3245990043300" })
    .expect(403)
    .expect((res) => {
      assert.equal(res.body.error, "branch_not_authorized");
    });

  await request(app)
    .post("/api/barcodes/products")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({
      id: "prod-bc-cpt-ignored",
      branchId: "b_cpt",
      barcode: "3245990043300",
      name: "Hennessy VS 750ML Updated",
      categoryId: "Spirits",
      costPrice: 5100,
      sellingPrice: 7200,
      stock: 3,
      reorderLevel: 2,
    })
    .expect(403)
    .expect((res) => {
      assert.equal(res.body.error, "branch_not_authorized");
    });

  await request(app)
    .post("/api/barcodes/resolve")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ branchId: "b_sip", barcode: "3245990043300" })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.available, true);
      assert.equal(res.body.product.name, "Hennessy VS 750ML");
      assert.equal(res.body.product.costPrice, 4800);
      assert.equal(res.body.product.sellingPrice, 6500);
      assert.equal(res.body.product.stock, 12);
    });

  await request(app)
    .post("/api/barcodes/products")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({
      branchId: "b_sip",
      barcode: "3245990043300",
      name: "Hennessy VS 750ML Final",
      categoryId: "Spirits",
      costPrice: 5200,
      sellingPrice: 6600,
      stock: 9,
      reorderLevel: 5,
    })
    .expect(200);

  await request(app)
    .post("/api/barcodes/resolve")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ branchId: "b_sip", barcode: "3245990043300" })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.available, true);
      assert.equal(res.body.product.name, "Hennessy VS 750ML Final");
      assert.equal(res.body.product.costPrice, 5200);
      assert.equal(res.body.product.sellingPrice, 6600);
      assert.equal(res.body.product.stock, 9);
    });
});

test("7a. WhatsApp webhooks require a Meta HMAC signature", async () => {
  const rawBody = JSON.stringify({ entry: [] });
  const signature = `sha256=${crypto
    .createHmac("sha256", process.env.WHATSAPP_APP_SECRET)
    .update(rawBody)
    .digest("hex")}`;

  await request(app)
    .post("/api/whatsapp/webhook")
    .set("Content-Type", "application/json")
    .send(rawBody)
    .expect(401)
    .expect({ error: "invalid_webhook_signature" });

  await request(app)
    .post("/api/whatsapp/webhook")
    .set("Content-Type", "application/json")
    .set("X-Hub-Signature-256", signature)
    .send(rawBody)
    .expect(200)
    .expect({ ok: true, received: 0 });
});

test("8. AI endpoint reports missing server configuration without exposing provider calls", async () => {
  await withAdminSession(request(app)
    .post("/api/ai/ask")
    .send({
      system: "Answer briefly.",
      messages: [{ role: "user", content: "hello" }],
    }))
    .expect(503)
    .expect((res) => {
      assert.equal(res.body.error, "ai_not_configured");
    });
});

test("9. sync push reports rejected invalid events so clients can clear non-retryable queue items", async () => {
  await request(app)
    .post("/api/sync/push")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({ events: [{ id: "bad-sync-001", type: "notARealType", payload: { value: true } }] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected.length, 1);
      assert.equal(res.body.rejected[0].id, "bad-sync-001");
      assert.equal(res.body.rejected[0].reason, "unknown_type");
    });
});

test("9a. stock count sessions are branch-locked, resumable, and terminal-restricted", async () => {
  const sessionId = "sc-test-lock-a";
  const startedAt = Date.now();
  const openSession = {
    id: sessionId,
    type: "stockCountSession",
    branchId: "b_sip",
    clientTs: startedAt,
    updatedAt: startedAt,
    payload: {
      branchId: "b_sip",
      code: "SC-TEST",
      status: "open",
      startedBy: "Admin",
      startedAt,
      snapshotAt: startedAt,
      items: [{ productId: "prod-stock-count-1", expectedQty: 5, countedQty: null }],
    },
  };

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [openSession] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(sessionId));
    });

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({
      events: [{
        ...openSession,
        id: "sc-test-lock-b",
        clientTs: startedAt + 1,
        updatedAt: startedAt + 1,
        payload: { ...openSession.payload, code: "SC-TEST-2" },
      }],
    }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "stock_count_session_locked");
      assert.equal(res.body.rejected[0].sessionId, sessionId);
    });

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({
      events: [{
        ...openSession,
        clientTs: startedAt + 2,
        updatedAt: startedAt + 2,
        payload: {
          ...openSession.payload,
          items: [{ productId: "prod-stock-count-1", expectedQty: 5, countedQty: 6, countedBy: "Admin", countedAt: startedAt + 2 }],
        },
      }],
    }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(sessionId));
    });

  const stored = await pool.query("SELECT payload FROM records WHERE id = $1 AND type = 'stockCountSession'", [sessionId]);
  assert.equal(stored.rows[0].payload.items[0].countedQty, 6);

  const quickDraftId = "qid-test-resume-a";
  const quickDraft = {
    id: quickDraftId,
    type: "stockCountSession",
    branchId: "b_sip",
    clientTs: startedAt + 2,
    updatedAt: startedAt + 2,
    payload: {
      kind: "quick",
      branchId: "b_sip",
      status: "draft",
      startedBy: "Admin",
      startedAt: startedAt + 2,
      items: [{ productId: "prod-stock-count-1", countedQty: 4 }],
    },
  };
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [quickDraft] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "stock_count_session_locked");
      assert.equal(res.body.rejected[0].sessionId, sessionId);
    });

  const stockCountTerminal = await activateTestTerminal("Stock Count Lock Till");

  await withTerminalAuth(request(app)
    .post("/api/sync/push")
    .send({ events: [{ ...openSession, id: "sc-test-terminal-blocked" }] }), stockCountTerminal)
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "terminal_write_not_allowed");
    });

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({
      events: [
        {
          id: "mv-stock-count-commit",
          type: "stockMovement",
          branchId: "b_sip",
          clientTs: startedAt + 3,
          payload: { productId: "prod-stock-count-1", branchId: "b_sip", qty: 1, mode: "count", stockCountSessionId: sessionId, previousQty: 0, correctedQty: 1 },
        },
        {
          id: "cl-stock-count-commit",
          type: "countLog",
          branchId: "b_sip",
          clientTs: startedAt + 3,
          payload: { productId: "prod-stock-count-1", branchId: "b_sip", qty: 6, mode: "count", stockCountSessionId: sessionId },
        },
        {
          ...openSession,
          clientTs: startedAt + 3,
          updatedAt: startedAt + 3,
          payload: { ...openSession.payload, status: "committed", committedBy: "Admin", committedAt: startedAt + 3 },
        },
      ],
    }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes("mv-stock-count-commit"));
      assert.ok(res.body.accepted.includes("cl-stock-count-commit"));
  });

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [quickDraft] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(quickDraftId));
    });
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [{
      ...quickDraft,
      clientTs: startedAt + 4,
      updatedAt: startedAt + 4,
      payload: { ...quickDraft.payload, items: [{ productId: "prod-stock-count-1", countedQty: 8 }] },
    }] }))
    .expect(200);
  const storedQuickDraft = await pool.query("SELECT payload FROM records WHERE id = $1 AND type = 'stockCountSession'", [quickDraftId]);
  assert.equal(storedQuickDraft.rows[0].payload.status, "draft");
  assert.equal(storedQuickDraft.rows[0].payload.items[0].countedQty, 8);

  const cancelledAt = Date.now() + 1000;
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [{
      ...quickDraft,
      clientTs: cancelledAt,
      updatedAt: cancelledAt,
      payload: { ...quickDraft.payload, status: "cancelled", cancelledAt },
    }] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(quickDraftId));
    });
  const cancelledQuickDraft = await pool.query("SELECT payload FROM records WHERE id = $1 AND type = 'stockCountSession'", [quickDraftId]);
  assert.equal(cancelledQuickDraft.rows[0].payload.status, "cancelled");
});

test("9b. reversible stock-count debts sync by branch and cannot be created by terminals", async () => {
  const debtId = "cjd_sc-test-lock-a";
  const createdAt = Date.now();
  const jointDebt = {
    id: debtId,
    type: "cashierJointDebt",
    branchId: "b_sip",
    clientTs: createdAt,
    payload: {
      branchId: "b_sip",
      stockCountSessionId: "sc-test-lock-a",
      stockCountCode: "SC-TEST",
      source: "stock_count",
      status: "open",
      autoReversible: true,
      shortageUnits: 2,
      totalCents: 10001,
      cashierCount: 2,
      items: [{ productId: "prod-stock-count-1", productName: "Counted Product", missingQty: 2, unitCostCents: 5000.5, amountCents: 10001 }],
      shares: [
        { cashierId: "cashier-a", cashierName: "Cashier A", amountCents: 5001, paidCents: 0 },
        { cashierId: "cashier-b", cashierName: "Cashier B", amountCents: 5000, paidCents: 0 },
      ],
      createdBy: "Admin",
      ts: createdAt,
    },
  };

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [jointDebt] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(debtId));
    });

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [{
      ...jointDebt,
      id: "cjd-stock-count-auto-charge-blocked",
      payload: { ...jointDebt.payload }
    }] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "cashier_debt_stock_count_exists");
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const synced = res.body.events.find((event) => event.id === debtId && event.type === "cashierJointDebt");
      assert.ok(synced);
      assert.equal(synced.branchId, "b_sip");
      assert.equal(synced.payload.totalCents, 10001);
      assert.equal(synced.payload.shares.reduce((sum, share) => sum + share.amountCents, 0), 10001);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenC}`)
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.events.some((event) => event.id === debtId), false);
    });

  const terminal = await activateTestTerminal("Joint Debt Till");
  await withTerminalAuth(request(app)
    .post("/api/sync/push")
    .send({ events: [{ ...jointDebt, id: "cjd-terminal-blocked" }] }), terminal)
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "terminal_write_not_allowed");
    });

  const reviewId = "cjdr-sc-test-lock-a";
  const review = {
    id: reviewId,
    type: "cashierJointDebtReview",
    branchId: "b_sip",
    clientTs: createdAt + 1,
    payload: {
      debtId,
      branchId: "b_sip",
      decision: "written_off",
      reviewedBy: "Admin",
      reviewedAt: createdAt + 1,
    },
  };
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [review] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(reviewId));
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const synced = res.body.events.find((event) => event.id === reviewId && event.type === "cashierJointDebtReview");
      assert.ok(synced);
      assert.equal(synced.payload.decision, "written_off");
    });

  await withTerminalAuth(request(app)
    .post("/api/sync/push")
    .send({ events: [{ ...review, id: "cjdr-terminal-blocked" }] }), terminal)
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "terminal_write_not_allowed");
    });

  const paymentId = "cjdp-sc-test-lock-a-cashier-a";
  const jointDebtPayment = {
    id: paymentId,
    type: "cashierJointDebtPayment",
    branchId: "b_sip",
    clientTs: createdAt + 1,
    payload: {
      debtId,
      stockCountCode: "SC-TEST",
      branchId: "b_sip",
      cashierId: "cashier-a",
      cashierName: "Cashier A",
      amountCents: 2500,
      method: "cash",
      status: "captured",
      recordedBy: "Admin",
      ts: createdAt + 1,
    },
  };

  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [jointDebtPayment] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(paymentId));
    });

  // A device that retained this completed payment locally may replay its
  // original event after an app update. The stable event id must keep the
  // ledger to one payment rather than recording the settlement twice.
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({ events: [jointDebtPayment] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.ok(res.body.accepted.includes(paymentId));
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const payment = res.body.events.find((event) => event.id === paymentId && event.type === "cashierJointDebtPayment");
      assert.ok(payment);
      assert.equal(payment.payload.cashierId, "cashier-a");
      assert.equal(payment.payload.amountCents, 2500);
      assert.equal(res.body.events.filter((event) => event.id === paymentId).length, 1);
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenC}`)
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.events.some((event) => event.id === paymentId), false);
    });

  await withTerminalAuth(request(app)
    .post("/api/sync/push")
    .send({ events: [{ ...jointDebtPayment, id: "cjdp-terminal-blocked" }] }), terminal)
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0].reason, "terminal_write_not_allowed");
    });
});

test("9c. correcting a stock count reverses its stock movements and unpaid automatic debt", async () => {
  const ts = Date.now();
  const sessionId = "sc-test-correct-a";
  const session = {
    id: sessionId,
    type: "stockCountSession",
    branchId: "b_sip",
    clientTs: ts,
    updatedAt: ts,
    payload: {
      id: sessionId,
      branchId: "b_sip",
      code: "SC-CORRECT",
      status: "open",
      startedBy: "Admin",
      startedAt: ts,
      snapshotAt: ts,
      items: [{ productId: "prod-stock-count-1", expectedQty: 1, countedQty: 0 }],
    },
  };
  const movement = {
    id: "mv-stock-count-correct-a",
    type: "stockMovement",
    branchId: "b_sip",
    clientTs: ts + 1,
    payload: { productId: "prod-stock-count-1", branchId: "b_sip", qty: -1, mode: "count", stockCountSessionId: sessionId, previousQty: 1, correctedQty: 0 },
  };
  const debt = {
    id: "cjd-sc-test-correct-a",
    type: "cashierJointDebt",
    branchId: "b_sip",
    clientTs: ts + 1,
    payload: {
      branchId: "b_sip", stockCountSessionId: sessionId, stockCountCode: "SC-CORRECT", source: "stock_count", status: "open", autoReversible: true,
      shortageUnits: 1, totalCents: 5000, cashierCount: 1,
      items: [{ productId: "prod-stock-count-1", productName: "Counted Product", missingQty: 1, unitCostCents: 5000, amountCents: 5000 }],
      shares: [{ cashierId: "cashier-a", cashierName: "Cashier A", amountCents: 5000, paidCents: 0 }], ts,
    },
  };
  const committed = { ...session, clientTs: ts + 2, updatedAt: ts + 2, payload: { ...session.payload, status: "committed", committedAt: ts + 2 } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [session, movement, debt, committed] }))
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, []));

  const correction = { id: "scc-test-correct-a", type: "stockCountCorrection", branchId: "b_sip", clientTs: ts + 3, payload: { stockCountSessionId: sessionId, branchId: "b_sip", reason: "Wrong quantity entered" } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [correction] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(correction.id)));

  const correctedSession = await pool.query("SELECT payload FROM records WHERE id = $1 AND type = 'stockCountSession'", [sessionId]);
  assert.equal(correctedSession.rows[0].payload.status, "corrected");
  const correctionEvents = await pool.query("SELECT type, payload FROM events WHERE id IN ($1, $2)", [
    `stock-count-reversal:${correction.id}:${movement.id}`,
    `stock-count-debt-reversal:${correction.id}:${debt.id}`,
  ]);
  assert.equal(correctionEvents.rows.find((row) => row.type === "stockMovement")?.payload.qty, 1);
  assert.equal(correctionEvents.rows.find((row) => row.type === "cashierJointDebtReview")?.payload.decision, "reversed");
});

test("9d. committed terminal stock counts create one reversible debt for active branch cashiers", async () => {
  const ts = Date.now();
  const sessionId = "sc-test-server-auto-debt-a";
  await pool.query(
    `INSERT INTO credentials (id, kind, name, branch_id, rights, password_hash, status)
     VALUES ($1, 'cashier', $2, 'b_sip', $3::jsonb, $4, 'active')
     ON CONFLICT (id) DO UPDATE SET
       kind = EXCLUDED.kind,
       name = EXCLUDED.name,
       branch_id = EXCLUDED.branch_id,
       rights = EXCLUDED.rights,
       password_hash = EXCLUDED.password_hash,
       status = 'active'`,
    ["cashier-stock-count-auto", "Stock Count Cashier", JSON.stringify({ role: "Cashier" }), await bcrypt.hash("Cashier@123", 10)]
  );
  await pool.query(
    `INSERT INTO records (id, type, branch_id, updated_at, server_ts, deleted, payload)
     VALUES ($1, 'product', NULL, $2, $2, false, $3::jsonb)
     ON CONFLICT (type, id) DO UPDATE SET
       payload = EXCLUDED.payload,
       deleted = false`,
    ["prod-stock-count-1", ts, JSON.stringify({ id: "prod-stock-count-1", name: "Counted Product", costCents: 5000 })]
  );
  const opening = {
    id: sessionId,
    type: "stockCountSession",
    branchId: "b_sip",
    clientTs: ts,
    updatedAt: ts,
    payload: {
      id: sessionId, branchId: "b_sip", code: "SC-AUTO-DEBT", status: "open", startedBy: "Supervisor", startedAt: ts, snapshotAt: ts,
      items: [{ productId: "prod-stock-count-1", productName: "Counted Product", expectedQty: 1, countedQty: 0 }],
    },
  };
  const movement = {
    id: "mv-stock-count-auto-debt-a",
    type: "stockMovement",
    branchId: "b_sip",
    clientTs: ts + 1,
    payload: { productId: "prod-stock-count-1", branchId: "b_sip", qty: -1, mode: "count", stockCountSessionId: sessionId, previousQty: 1, correctedQty: 0 },
  };
  const committed = { ...opening, clientTs: ts + 2, updatedAt: ts + 2, payload: { ...opening.payload, status: "committed", committedAt: ts + 2 } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [opening, movement, committed] }))
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.rejected, []);
      assert.deepEqual(res.body.automaticCashierDebtIds, [`cjd-${sessionId}`]);
    });
  const automaticDebt = await pool.query("SELECT payload FROM events WHERE id = $1 AND type = 'cashierJointDebt'", [`cjd-${sessionId}`]);
  assert.equal(automaticDebt.rows[0].payload.autoReversible, true);
  assert.equal(automaticDebt.rows[0].payload.status, "pending_review");
  assert.equal(automaticDebt.rows[0].payload.totalCents, 5000);
  assert.equal(automaticDebt.rows[0].payload.shares[0].cashierId, "cashier-stock-count-auto");

  const approval = {
    id: "cjdr-stock-count-auto-debt-a",
    type: "cashierJointDebtReview",
    branchId: "b_sip",
    clientTs: ts + 3,
    payload: { debtId: `cjd-${sessionId}`, branchId: "b_sip", decision: "approved", reviewedAt: ts + 3 },
  };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [approval] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(approval.id)));
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [{ ...approval, id: "cjdr-stock-count-auto-debt-repeat", clientTs: ts + 4 }] }))
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0].reason, "cashier_debt_already_reviewed"));

  const correction = {
    id: "scc-test-server-auto-debt-a",
    type: "stockCountCorrection",
    branchId: "b_sip",
    clientTs: ts + 3,
    payload: { stockCountSessionId: sessionId, branchId: "b_sip", reason: "Correcting a counted quantity" },
  };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [correction] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(correction.id)));
  const reversalEvents = await pool.query("SELECT type, payload FROM events WHERE id IN ($1, $2)", [
    `stock-count-reversal:${correction.id}:${movement.id}`,
    `stock-count-debt-reversal:${correction.id}:cjd-${sessionId}`,
  ]);
  assert.equal(reversalEvents.rows.find((row) => row.type === "stockMovement")?.payload.qty, 1);
  assert.equal(reversalEvents.rows.find((row) => row.type === "cashierJointDebtReview")?.payload.decision, "reversed");
});

test("9e. a received purchase reversal removes only untouched stock and restores branch cost", async () => {
  const ts = Date.now();
  const product = { id: "purchase-reversal-product", type: "product", updatedAt: ts, payload: { id: "purchase-reversal-product", sku: "REV-COST", name: "Reversal Cost Product", branchCosts: { b_sip: { costCents: 4000 } } } };
  const purchase = { id: "purchase-reversal-line", type: "purchase", branchId: "b_sip", updatedAt: ts + 1, payload: { id: "purchase-reversal-line", batchId: "purchase-reversal-batch", batchNo: "PO-REV", branchId: "b_sip", productId: product.id, productName: "Reversal Cost Product", qty: 5, costCents: 6000, lineTotalCents: 30000, status: "received", receivedAt: ts + 1 } };
  const receipt = { id: "purchase-reversal-receipt", type: "stockMovement", branchId: "b_sip", clientTs: ts + 2, payload: { productId: product.id, branchId: "b_sip", purchaseId: purchase.id, purchaseBatchId: "purchase-reversal-batch", purchaseBatchNo: "PO-REV", qty: 5, costCents: 6000, previousCostCents: 4000, valueCents: 30000, reason: "Purchase supplier", ts: ts + 2 } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [product, purchase, receipt] }))
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, []));

  const reversal = { id: "purchase-reversal-event", type: "purchaseReversal", branchId: "b_sip", clientTs: ts + 3, payload: { purchaseIds: [purchase.id], purchaseBatchId: "purchase-reversal-batch", purchaseBatchNo: "PO-REV", branchId: "b_sip", reason: "Supplier receipt was entered twice" } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [reversal] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(reversal.id)));

  const reversedPurchase = await pool.query("SELECT payload FROM records WHERE type = 'purchase' AND id = $1", [purchase.id]);
  assert.equal(reversedPurchase.rows[0].payload.status, "reversed");
  const reversalMovement = await pool.query("SELECT payload FROM events WHERE id = $1", [`purchase-reversal-stock:${reversal.id}:${receipt.id}`]);
  assert.equal(reversalMovement.rows[0].payload.qty, -5);
  assert.equal(reversalMovement.rows[0].payload.mode, "purchase_reversal");
  const updatedProduct = await pool.query("SELECT payload FROM records WHERE type = 'product' AND id = $1", [product.id]);
  assert.equal(updatedProduct.rows[0].payload.branchCosts.b_sip.costCents, 4000);

  const replay = await withAdminSession(request(app).post("/api/sync/push").send({ events: [reversal] })).expect(200);
  assert.deepEqual(replay.body.rejected, []);
});

test("9f. a legacy purchase reversal records an admin-entered prior cost instead of guessing", async () => {
  const ts = Date.now();
  // Simulates an earlier terminal with a clock ahead of the server. The
  // reversal must still restore cost instead of being ignored as "older".
  const product = { id: "legacy-purchase-reversal-product", type: "product", updatedAt: ts + 60000, payload: { id: "legacy-purchase-reversal-product", sku: "LEGACY-REV", name: "Legacy Reversal Product", branchCosts: { b_sip: { costCents: 6100 } } } };
  const purchase = { id: "legacy-purchase-reversal-line", type: "purchase", branchId: "b_sip", updatedAt: ts + 1, payload: { id: "legacy-purchase-reversal-line", batchId: "legacy-purchase-reversal-batch", batchNo: "PO-LEGACY-REV", branchId: "b_sip", productId: product.id, productName: "Legacy Reversal Product", qty: 3, costCents: 6100, lineTotalCents: 18300, status: "received", receivedAt: ts + 1 } };
  // Older receipts did not contain previousCostCents, which must never be guessed.
  const receipt = { id: "legacy-purchase-reversal-receipt", type: "stockMovement", branchId: "b_sip", clientTs: ts + 2, payload: { productId: product.id, branchId: "b_sip", purchaseId: purchase.id, purchaseBatchId: "legacy-purchase-reversal-batch", purchaseBatchNo: "PO-LEGACY-REV", qty: 3, costCents: 6100, valueCents: 18300, reason: "Purchase supplier", ts: ts + 2 } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [product, purchase, receipt] })).expect(200);

  const reversal = { id: "legacy-purchase-reversal-event", type: "purchaseReversal", branchId: "b_sip", clientTs: ts + 3, payload: { purchaseIds: [purchase.id], purchaseBatchId: "legacy-purchase-reversal-batch", purchaseBatchNo: "PO-LEGACY-REV", branchId: "b_sip", reason: "Supplier receipt was entered twice", manualPreviousCosts: { [product.id]: 4200 } } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [reversal] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(reversal.id)));

  const updatedProduct = await pool.query("SELECT payload FROM records WHERE type = 'product' AND id = $1", [product.id]);
  assert.equal(updatedProduct.rows[0].payload.branchCosts.b_sip.costCents, 4200);
  const audit = await pool.query("SELECT payload FROM events WHERE id = $1", [reversal.id]);
  assert.equal(audit.rows[0].payload.manualPreviousCosts[product.id], 4200);
});

test("9c. payroll recovery is limited to an admin and cashier debts older than 30 days", async () => {
  const oldDebtId = "cjd-payroll-old";
  const oldCreatedAt = Date.now() - (31 * 24 * 60 * 60 * 1000);
  const debt = {
    id: oldDebtId,
    type: "cashierJointDebt",
    branchId: "b_sip",
    clientTs: oldCreatedAt,
    payload: {
      id: oldDebtId,
      branchId: "b_sip",
      stockCountCode: "SC-PAYROLL-OLD",
      totalCents: 9000,
      shares: [{ cashierId: "cashier-a", cashierName: "Cashier A", amountCents: 9000, paidCents: 0 }],
      ts: oldCreatedAt,
    },
  };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [debt] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(oldDebtId)));

  const payrollPayment = {
    id: "cjdp-payroll-old",
    type: "cashierJointDebtPayment",
    branchId: "b_sip",
    clientTs: Date.now(),
    payload: {
      debtId: oldDebtId,
      branchId: "b_sip",
      cashierId: "cashier-a",
      amountCents: 9000,
      method: "payroll",
      status: "captured",
      ts: Date.now(),
    },
  };
  await request(app)
    .post("/api/sync/push")
    .set("X-Session-Token", state.supervisorSessionToken)
    .send({ events: [payrollPayment] })
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0]?.reason, "admin_payroll_settlement_required"));

  await withAdminSession(request(app).post("/api/sync/push").send({ events: [payrollPayment] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(payrollPayment.id)));

  const recentDebtId = "cjd-payroll-recent";
  const recentDebt = {
    ...debt,
    id: recentDebtId,
    clientTs: Date.now(),
    payload: { ...debt.payload, id: recentDebtId, ts: Date.now() },
  };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [recentDebt] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(recentDebtId)));
  await withAdminSession(request(app).post("/api/sync/push").send({
    events: [{ ...payrollPayment, id: "cjdp-payroll-recent", payload: { ...payrollPayment.payload, debtId: recentDebtId } }],
  }))
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0]?.reason, "payroll_debt_minimum_age_not_met"));

  const oldInvoiceId = "invoice-payroll-old";
  const oldInvoice = {
    id: oldInvoiceId,
    type: "invoice",
    branchId: "b_sip",
    clientTs: oldCreatedAt,
    payload: { id: oldInvoiceId, branchId: "b_sip", totalCents: 5000, paidCents: 0, cashierId: "cashier-a", cashier: "Cashier A", ts: oldCreatedAt },
  };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [oldInvoice] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(oldInvoiceId)));
  const invoicePayrollPayment = {
    id: "payment-payroll-old-invoice",
    type: "payment",
    branchId: "b_sip",
    clientTs: Date.now(),
    payload: { invoiceId: oldInvoiceId, orderId: oldInvoiceId, branchId: "b_sip", amountCents: 5000, method: "payroll", status: "captured", ts: Date.now() },
  };
  await request(app)
    .post("/api/sync/push")
    .set("X-Session-Token", state.supervisorSessionToken)
    .send({ events: [invoicePayrollPayment] })
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0]?.reason, "admin_payroll_settlement_required"));
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [invoicePayrollPayment] }))
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(invoicePayrollPayment.id)));

  const recentInvoiceId = "invoice-payroll-recent";
  const recentInvoice = { ...oldInvoice, id: recentInvoiceId, clientTs: Date.now(), payload: { ...oldInvoice.payload, id: recentInvoiceId, ts: Date.now() } };
  await withAdminSession(request(app).post("/api/sync/push").send({ events: [recentInvoice] })).expect(200);
  await withAdminSession(request(app).post("/api/sync/push").send({
    events: [{ ...invoicePayrollPayment, id: "payment-payroll-recent-invoice", payload: { ...invoicePayrollPayment.payload, invoiceId: recentInvoiceId, orderId: recentInvoiceId } }],
  }))
    .expect(200)
    .expect((res) => assert.equal(res.body.rejected[0]?.reason, "payroll_invoice_minimum_age_not_met"));
});

test("10. user credentials created on one device work for login on another device", async () => {
  state.loginTerminal = await activateTestTerminal();
  const unique = Date.now().toString(36);
  const cashierId = `cashier-cloud-${unique}`;
  const cashierPin = unique.replace(/\D/g, "").padEnd(4, "8").slice(0, 4);
  const managerId = `manager-cloud-${unique}`;
  const managerEmail = `cloud.manager.${unique}@example.com`;
  state.cashierId = cashierId;
  state.cashierPin = cashierPin;
  state.managerId = managerId;
  state.managerEmail = managerEmail;

  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: cashierId,
      name: "Cloud Cashier",
      role: "Cashier",
      pin: cashierPin,
      branchId: "b_sip",
      rights: ["sell", "customers"],
    }))
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.ok, true);
      assert.equal(res.body.account.id, cashierId);
      assert.equal(res.body.user.id, cashierId);
      assert.equal(res.body.user.name, "Cloud Cashier");
      assert.equal(res.body.user.branchId, "b_sip");
      assert.equal(res.body.user.pin, undefined);
      assert.equal(res.body.user.password, undefined);
    });

  const cashierRecord = await pool.query("SELECT payload, deleted FROM records WHERE type = 'user' AND id = $1", [cashierId]);
  assert.equal(cashierRecord.rows[0].deleted, false);
  assert.equal(cashierRecord.rows[0].payload.name, "Cloud Cashier");
  assert.equal(cashierRecord.rows[0].payload.pin, undefined);
  assert.equal(cashierRecord.rows[0].payload.password, undefined);

  await request(app)
    .post("/api/auth/login")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .send({ identifier: cashierId, pin: cashierPin, branchId: "b_sip" })
    .expect(401)
    .expect((res) => {
      assert.equal(res.body.error, "registered_terminal_required");
    });

  await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: cashierId, pin: cashierPin, branchId: "b_sip" })
    .expect(200)
    .expect((res) => {
      assert.ok(res.body.account, `Expected account in login response, got ${JSON.stringify(res.body)}`);
      assert.equal(res.body.account.id, cashierId);
      assert.equal(res.body.account.name, "Cloud Cashier");
      assert.equal(res.body.account.branchId, "b_sip");
      assert.ok(res.body.sessionToken);
    });

  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: managerId,
      name: "Cloud Manager",
      role: "Manager",
      email: managerEmail,
      password: "Manager@123",
      branchId: "b_sip",
      rights: ["sell", "users"],
    }))
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.ok, true);
      assert.equal(res.body.account.id, managerId);
    });

  await withAdminSession(request(app).get("/api/auth/users"))
    .expect(200)
    .expect((res) => {
      assert.ok(res.body.users.some((user) => user.id === cashierId));
      assert.ok(res.body.users.some((user) => user.id === managerId));
      assert.ok(!res.body.users.some((user) => user.id === "admin"));
    });

  await request(app)
    .post("/api/auth/login")
    .send({ identifier: managerEmail, password: "Manager@123" })
    .expect(200)
    .expect((res) => {
      assert.ok(res.body.account, `Expected account in manager login response, got ${JSON.stringify(res.body)}`);
      assert.equal(res.body.account.id, managerId);
      assert.equal(res.body.account.name, "Cloud Manager");
      assert.ok(res.body.sessionToken);
    });

  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "admin",
      name: "Owner Admin",
      role: "Admin",
      email: "admin.cloud@example.com",
      password: "Admin@123",
    }))
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.account.id, "admin");
      assert.equal(res.body.account.kind, "admin");
      assert.equal(res.body.account.role, "Admin");
    });
  await pool.query("UPDATE credentials SET email_verified = true WHERE id = 'admin'");

  await request(app)
    .post("/api/auth/login")
    .send({ identifier: "admin.cloud@example.com", password: "Admin@123" })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.account.id, "admin");
      assert.equal(res.body.account.role, "Admin");
      assert.ok(res.body.sessionToken);
    });
});

test("10b. cashier PINs must be unique", async () => {
  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "duplicate-pin-cashier",
      name: "Duplicate Pin Cashier",
      role: "Cashier",
      pin: state.cashierPin,
      branchId: "b_sip",
      rights: ["sell"],
    }))
    .expect(409)
    .expect((res) => {
      assert.equal(res.body.error, "duplicate_pin");
    });
});

test("10c. checkout PIN verification requires the logged-in cashier on a registered terminal", async () => {
  await request(app)
    .post("/api/auth/verify-pin")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .send({ accountId: state.cashierId, pin: state.cashierPin })
    .expect(401)
    .expect((res) => {
      assert.equal(res.body.error, "registered_terminal_required");
    });

  await withTerminalAuth(request(app).post("/api/auth/verify-pin"), state.loginTerminal)
    .send({ accountId: state.cashierId, pin: "0000" })
    .expect(401)
    .expect((res) => {
      assert.equal(res.body.error, "invalid_pin");
    });

  await withTerminalAuth(request(app).post("/api/auth/verify-pin"), state.loginTerminal)
    .send({ accountId: state.cashierId, pin: state.cashierPin })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.ok, true);
    });
});

test("10d. emergency checkout requires a branch-authorized supervisor PIN and active cashier session", async () => {
  const supervisorPin = state.cashierPin === "7391" ? "7392" : "7391";
  const managerPin = [state.cashierPin, supervisorPin].includes("7393") ? "7394" : "7393";

  await withAdminSession(request(app)
    .post("/api/auth/users/supervisor-all-branches/emergency-pin")
    .send({ pin: supervisorPin }))
    .expect(200)
    .expect((res) => assert.equal(res.body.ok, true));

  await withAdminSession(request(app)
    .post("/api/auth/users/manager-cape-town/emergency-pin")
    .send({ pin: managerPin }))
    .expect(200);

  await withAdminSession(request(app)
    .post("/api/auth/users/supervisor-all-branches/emergency-pin")
    .send({ pin: state.cashierPin }))
    .expect(409)
    .expect((res) => assert.equal(res.body.error, "duplicate_pin"));

  const login = await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: state.cashierId, pin: state.cashierPin, branchId: "b_sip" })
    .expect(200);
  const checkout = {
    sessionToken: login.body.sessionToken,
    cashierAccountId: state.cashierId,
  };

  await request(app)
    .post("/api/auth/verify-supervisor-pin")
    .send({ ...checkout, pin: supervisorPin })
    .expect(401)
    .expect((res) => assert.equal(res.body.error, "registered_terminal_required"));

  await withTerminalAuth(request(app).post("/api/auth/verify-supervisor-pin"), state.loginTerminal)
    .send({ ...checkout, pin: state.cashierPin })
    .expect(401)
    .expect((res) => assert.equal(res.body.error, "invalid_supervisor_pin"));

  await withTerminalAuth(request(app).post("/api/auth/verify-supervisor-pin"), state.loginTerminal)
    .send({ ...checkout, pin: managerPin })
    .expect(401)
    .expect((res) => assert.equal(res.body.error, "invalid_supervisor_pin"));

  await withTerminalAuth(request(app).post("/api/auth/verify-supervisor-pin"), state.loginTerminal)
    .send({ ...checkout, pin: supervisorPin })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.ok, true);
      assert.equal(res.body.supervisor.id, "supervisor-all-branches");
      assert.equal(res.body.supervisor.role, "supervisor");
    });
});

test("11. cloud login sessions can be validated and revoked", async () => {
  const login = await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: state.cashierId, pin: state.cashierPin, branchId: "b_sip", deviceName: "Test Till" })
    .expect(200);
  const token = login.body.sessionToken;
  assert.ok(token);

  await pool.query(
    "UPDATE user_sessions SET expires_at = now() + interval '1 minute' WHERE id = $1",
    [login.body.sessionId]
  );

  await request(app)
    .post("/api/auth/session")
    .send({ sessionToken: token })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.account.id, state.cashierId);
      assert.equal(res.body.account.status, "active");
    });

  const renewed = await pool.query("SELECT expires_at FROM user_sessions WHERE id = $1", [login.body.sessionId]);
  assert.ok(
    new Date(renewed.rows[0].expires_at).getTime() > Date.now() + 13 * 24 * 60 * 60 * 1000,
    "active cashier sessions should receive a fresh rolling expiry"
  );

  await request(app)
    .post("/api/auth/logout")
    .send({ sessionToken: token })
    .expect(200);

  await request(app)
    .post("/api/auth/session")
    .send({ sessionToken: token })
    .expect(401);
});

test("11b. revoking a terminal invalidates employee sessions from that terminal", async () => {
  const terminal = await activateTestTerminal("Session Revoke Till");
  const login = await withTerminalAuth(request(app).post("/api/auth/login"), terminal, "2.0.59")
    .send({ identifier: state.cashierId, pin: state.cashierPin, branchId: "b_sip" })
    .expect(200);

  await withAdminSession(request(app).get("/api/auth/terminals"))
    .expect(200)
    .expect((res) => {
      const refreshed = res.body.terminals.find((item) => item.uuid === terminal.uuid);
      assert.equal(refreshed?.appVersion, "2.0.59");
    });

  await withAdminSession(request(app)
    .post(`/api/auth/terminals/${terminal.uuid}`)
    .send({ action: "revoke" }))
    .expect(200);

  await request(app)
    .post("/api/auth/session")
    .send({ sessionToken: login.body.sessionToken })
    .expect(401);

  await withTerminalAuth(request(app).post("/api/sync/push"), terminal)
    .send({ events: [] })
    .expect(401);
});

test("12. deleted users are inactive immediately and cannot log in again", async () => {
  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "delete-me-cashier",
      name: "Delete Me",
      role: "Cashier",
      pin: "8899",
      branchId: "b_sip",
      rights: ["sell"],
    }))
    .expect(200);

  await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: "delete-me-cashier", pin: "8899", branchId: "b_sip" })
    .expect(200);

  await withAdminSession(request(app)
    .post("/api/auth/users/delete-me-cashier/delete")
    .send({}))
    .expect(200);

  const deletedRecord = await pool.query("SELECT payload, deleted FROM records WHERE type = 'user' AND id = $1", ["delete-me-cashier"]);
  assert.equal(deletedRecord.rows[0].deleted, true);
  assert.equal(deletedRecord.rows[0].payload.status, "deleted");

  await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: "delete-me-cashier", pin: "8899", branchId: "b_sip" })
    .expect(401);
});

test("12a. disabled users cannot log in and can be enabled again", async () => {
  const userId = "toggle-me-cashier";
  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: userId,
      name: "Toggle Me",
      role: "Cashier",
      pin: "8898",
      branchId: "b_sip",
      rights: ["sell"],
    }))
    .expect(200);

  const login = await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: userId, pin: "8898", branchId: "b_sip" })
    .expect(200);

  await withAdminSession(request(app)
    .post(`/api/auth/users/${userId}/status`)
    .send({ status: "inactive" }))
    .expect(200)
    .expect((res) => assert.equal(res.body.user.status, "inactive"));

  await request(app)
    .post("/api/auth/session")
    .send({ sessionToken: login.body.sessionToken })
    .expect(401);

  await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: userId, pin: "8898", branchId: "b_sip" })
    .expect(401);

  await withAdminSession(request(app).get("/api/auth/users"))
    .expect(200)
    .expect((res) => {
      const user = res.body.users.find((item) => item.id === userId);
      assert.equal(user.status, "inactive");
    });

  await withAdminSession(request(app)
    .post(`/api/auth/users/${userId}/status`)
    .send({ status: "active" }))
    .expect(200)
    .expect((res) => assert.equal(res.body.user.status, "active"));

  await withTerminalAuth(request(app).post("/api/auth/login"), state.loginTerminal)
    .send({ identifier: userId, pin: "8898", branchId: "b_sip" })
    .expect(200);
});

test("13. fingerprint templates are encrypted at rest and checkout requires an active session", async () => {
  const template = "SECUGEN_TEMPLATE_BASE64_SAMPLE";
  await withAdminSession(request(app)
    .post("/api/auth/fingerprints/enroll")
    .send({ userId: state.cashierId, template, deviceSerial: "HAMSTER-001" }))
    .expect(200);

  const stored = await pool.query("SELECT finger_template, device_serial FROM user_fingerprints WHERE user_id = $1", [state.cashierId]);
  assert.equal(stored.rows[0].device_serial, "HAMSTER-001");
  assert.notEqual(stored.rows[0].finger_template, template);
  assert.match(stored.rows[0].finger_template, /^v1:/);

  await withAdminSession(request(app).get("/api/auth/users"))
    .expect(200)
    .expect((res) => {
      const cashier = res.body.users.find((user) => user.id === state.cashierId);
      assert.equal(cashier.fingerprintEnrolled, true);
    });

  await request(app)
    .post("/api/auth/fingerprints/templates")
    .set("Authorization", `Bearer ${state.tokenA}`)
    .send({})
    .expect(401);

  await withTerminalAuth(
    request(app).post("/api/auth/fingerprints/templates"),
    state.loginTerminal
  )
    .send({ userId: state.cashierId })
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.templates.length, 1);
      assert.equal(res.body.templates[0].userId, state.cashierId);
      assert.equal(res.body.templates[0].template, template);
    });

  await request(app)
    .post("/api/auth/fingerprints/login")
    .send({ userId: state.cashierId, deviceSerial: "HAMSTER-001" })
    .expect(503)
    .expect({ error: "fingerprint_sign_in_unavailable" });

  await withTerminalAuth(request(app).post("/api/auth/fingerprints/login"), state.loginTerminal)
    .send({ userId: state.cashierId, branchId: "b_sip", deviceSerial: "HAMSTER-001" })
    .expect(503)
    .expect({ error: "fingerprint_sign_in_unavailable" });

  const cashierLogin = await withTerminalAuth(
    request(app).post("/api/auth/login"),
    state.loginTerminal
  )
    .send({ identifier: state.cashierId, pin: state.cashierPin, branchId: "b_sip" })
    .expect(200);

  await withTerminalAuth(
    request(app).post("/api/auth/fingerprints/checkout"),
    state.loginTerminal
  )
    .send({
      sessionToken: cashierLogin.body.sessionToken,
      userId: state.cashierId,
      branchId: "b_sip",
      deviceSerial: "HAMSTER-001",
    })
    .expect(200)
    .expect({ ok: true });

  await withTerminalAuth(
    request(app).post("/api/auth/fingerprints/checkout"),
    state.loginTerminal
  )
    .send({
      sessionToken: "not-a-session",
      userId: state.cashierId,
      branchId: "b_sip",
      deviceSerial: "HAMSTER-001",
    })
    .expect(401)
    .expect({ error: "invalid_session" });

  await withAdminSession(request(app)
    .post("/api/auth/users")
    .send({
      id: "unreadable-fingerprint",
      name: "Unreadable Fingerprint",
      role: "Cashier",
      pin: "8811",
      branchId: "b_sip",
      rights: ["sell"],
    }))
    .expect(200);
  await pool.query(
    `INSERT INTO user_fingerprints
      (id, user_id, finger_template, finger_template_hash, device_serial, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())`,
    ["fp-unreadable", "unreadable-fingerprint", "v1:invalid", "invalid", "HAMSTER-BAD"]
  );

  await withTerminalAuth(
    request(app).post("/api/auth/fingerprints/templates"),
    state.loginTerminal
  )
    .send({})
    .expect(200)
    .expect((res) => {
      assert.equal(res.body.templates.some((row) => row.userId === "unreadable-fingerprint"), false);
      assert.equal(res.body.templates.some((row) => row.userId === state.cashierId), true);
    });
});

test("15. sync stream notifies clients after a committed push", async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/api/sync/stream?token=${encodeURIComponent(state.tokenA)}`, {
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function readEvent(name) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\n\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        if (block.includes(`event: ${name}`)) return block;
      }
    }
    throw new Error(`missing_${name}_event`);
  }

  try {
    await readEvent("connected");
  await withAdminSession(request(app)
    .post("/api/sync/push")
    .send({
        events: [{
          id: "inv-stream-001",
          type: "invoice",
          branchId: "b_sip",
          clientTs: Date.now(),
          payload: { totalCents: 1000, status: "open" },
        }],
    }))
      .expect(200);
    const block = await readEvent("sync");
    assert.match(block, /"types":\["invoice"\]/);
  } finally {
    controller.abort();
    server.close();
  }
});

test("15a. an approved fully verified M-Pesa invoice void releases its allocation exactly once", async () => {
  const suffix = crypto.randomUUID();
  const branchId = "b_sip";
  const issuedAt = Date.now();
  const invoiceId = `voided-mpesa-invoice-${suffix}`;
  const paymentId = `voided-mpesa-payment-${suffix}`;
  const transactionId = `voided-mpesa-transaction-${suffix}`;
  const allocationId = `voided-mpesa-allocation-${suffix}`;
  const requestId = `voided-mpesa-request-${suffix}`;
  const decisionId = `voided-mpesa-decision-${suffix}`;

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: invoiceId,
        type: "invoice",
        branchId,
        clientTs: issuedAt,
        payload: { branchId, number: `RCP-VOID-${suffix.slice(0, 8)}`, totalCents: 12500, status: "open", items: [] },
      }, {
        id: paymentId,
        type: "payment",
        branchId,
        clientTs: issuedAt + 1,
        payload: {
          id: paymentId,
          invoiceId,
          branchId,
          method: "Mpesa",
          amountCents: 12500,
          status: "captured",
          providerVerified: true,
          kopokopoTransactionId: transactionId,
          kopokopoAllocationId: allocationId,
        },
      }],
    })
    .expect(200);

  await pool.query(
    `INSERT INTO kopokopo_transactions
      (id, webhook_event_id, reference, reference_last4, amount_cents, allocated_cents, currency, status, branch_id)
     VALUES ($1, $2, $3, 'MPSA', 12500, 12500, 'KES', 'Received', $4)`,
    [transactionId, `event-${suffix}`, `TESTMPSA${suffix}`, branchId]
  );
  await pool.query(
    `INSERT INTO kopokopo_allocations
      (id, transaction_id, invoice_id, branch_id, amount_cents, batch_idempotency_key, local_payment_id)
     VALUES ($1, $2, $3, $4, 12500, $5, $6)`,
    [allocationId, transactionId, invoiceId, branchId, `batch-${suffix}`, paymentId]
  );

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: requestId,
        type: "invoiceVoidRequest",
        branchId,
        clientTs: issuedAt + 2,
        payload: { invoiceId, branchId, reason: "Wrong invoice entry" },
      }],
    })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [requestId]));

  const approve = {
    id: decisionId,
    type: "invoiceVoidDecision",
    branchId,
    clientTs: issuedAt + 3,
    payload: { invoiceId, branchId, requestId, decision: "approved" },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [approve] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [decisionId]));
  // A retry after a lost response cannot release the receipt a second time.
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [approve] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [decisionId]));

  const transaction = await pool.query(
    "SELECT allocated_cents AS \"allocatedCents\" FROM kopokopo_transactions WHERE id = $1",
    [transactionId]
  );
  const allocation = await pool.query("SELECT status FROM kopokopo_allocations WHERE id = $1", [allocationId]);
  const release = await pool.query(
    "SELECT payload FROM events WHERE id = $1 AND type = 'paymentRelease'",
    [`payment-release:${allocationId}`]
  );
  assert.equal(Number(transaction.rows[0]?.allocatedCents), 0);
  assert.equal(allocation.rows[0]?.status, "released");
  assert.equal(release.rowCount, 1);
  assert.equal(release.rows[0]?.payload?.paymentId, paymentId);
});

test("15b. an approved partial item void restores stock once and reaches every branch device", async () => {
  const suffix = crypto.randomUUID();
  const invoiceId = `partial-void-invoice-${suffix}`;
  const requestId = `partial-void-request-${suffix}`;
  const decisionId = `partial-void-decision-${suffix}`;
  const branchId = "b_sip";
  const productId = `partial-void-product-${suffix}`;
  const issuedAt = Date.now();

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: invoiceId,
        type: "invoice",
        branchId,
        clientTs: issuedAt,
        payload: {
          branchId,
          totalCents: 30000,
          paidCents: 0,
          items: [{ productId, name: "Partial void test item", qty: 3, priceCents: 10000, unitCostCents: 4500 }],
        },
      }],
    })
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(invoiceId)));

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: requestId,
        type: "invoiceLineVoidRequest",
        branchId,
        clientTs: issuedAt + 1,
        payload: { invoiceId, branchId, lineIndex: 0, qty: 1, reason: "Customer returned one item" },
      }],
    })
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(requestId)));

  await withAdminSession(request(app).post("/api/sync/push"))
    .send({
      events: [{
        id: decisionId,
        type: "invoiceLineVoidDecision",
        branchId,
        clientTs: issuedAt + 2,
        payload: { invoiceId, branchId, requestId, lineIndex: 0, qty: 1, decision: "approved" },
      }],
    })
    .expect(200)
    .expect((res) => assert.ok(res.body.accepted.includes(decisionId)));

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      const returns = res.body.events.filter((event) => event.type === "stockMovement"
        && event.payload?.source === "invoice_line_void"
        && event.payload?.voidRequestId === requestId);
      assert.equal(returns.length, 1);
      assert.equal(returns[0].branchId, branchId);
      assert.equal(returns[0].payload.productId, productId);
      assert.equal(returns[0].payload.qty, 1);
      assert.equal(returns[0].payload.unitCostCents, 4500);
      assert.equal(returns[0].payload.invoiceId, invoiceId);
    });
});

test("15c. external stock loans use the shared stock ledger and cannot be duplicated or over-returned", async () => {
  const suffix = crypto.randomUUID();
  const branchId = "b_sip";
  const productId = `external-loan-product-${suffix}`;
  const issueId = `external-loan-issue-${suffix}`;
  const returnId = `external-loan-return-${suffix}`;
  const ts = Date.now();
  const terminal = await activateTestTerminal(`External loan ledger ${suffix}`, branchId);
  const product = {
    id: productId,
    type: "product",
    updatedAt: ts,
    payload: { name: "External loan test product", sku: `LOAN-${suffix.slice(0, 8)}`, costCents: 42500, priceCents: 70000 },
  };
  const branchProduct = {
    id: `external-loan-branch-product-${suffix}`,
    type: "branchProduct",
    branchId,
    updatedAt: ts + 1,
    payload: { branchId, productId, stockQty: 10, movingAverageCostCents: 42500 },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [product, branchProduct] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.rejected, []));

  const issue = {
    id: issueId,
    type: "externalStockLoan",
    branchId,
    clientTs: ts + 2,
    payload: { branchId, borrowerName: "Outside Shop", borrowerPhone: "0700000000", dueAt: ts + 86400000, items: [{ productId, qty: 3 }] },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [issue] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [issueId]));
  // A timed-out browser may retry the same request. It must not issue stock twice.
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [issue] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [issueId]));

  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => assert.equal(res.body.products.find((item) => item.id === productId)?.stockQty, 7));
  const issueMovements = await pool.query(
    "SELECT payload FROM events WHERE type = 'stockMovement' AND payload->>'externalStockLoanId' = $1",
    [issueId]
  );
  assert.equal(issueMovements.rowCount, 1);
  assert.equal(issueMovements.rows[0].payload.qty, -3);
  assert.equal(issueMovements.rows[0].payload.stockBaseQty, 10);

  const returned = {
    id: returnId,
    type: "externalStockLoanReturn",
    branchId,
    clientTs: ts + 3,
    payload: { branchId, externalStockLoanId: issueId, items: [{ productId, qty: 2 }], notes: "Two units returned" },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [returned] })
    .expect(200)
    .expect((res) => assert.deepEqual(res.body.accepted, [returnId]));
  await withTerminalAuth(request(app).get("/api/sync/catalog"), terminal)
    .expect(200)
    .expect((res) => assert.equal(res.body.products.find((item) => item.id === productId)?.stockQty, 9));

  const invalidReturn = {
    ...returned,
    id: `external-loan-return-too-many-${suffix}`,
    clientTs: ts + 4,
    payload: { ...returned.payload, items: [{ productId, qty: 2 }] },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [invalidReturn] })
    .expect(200)
    .expect((res) => {
      assert.deepEqual(res.body.accepted, []);
      assert.equal(res.body.rejected[0]?.reason, "external_stock_loan_return_exceeds_open_quantity");
    });

  await request(app)
    .get("/api/sync/pull?since=0")
    .set("Authorization", `Bearer ${state.tokenB}`)
    .expect(200)
    .expect((res) => {
      assert.ok(res.body.events.some((event) => event.id === issueId && event.type === "externalStockLoan"));
      assert.ok(res.body.events.some((event) => event.id === returnId && event.type === "externalStockLoanReturn"));
      const movements = res.body.events.filter((event) => event.type === "stockMovement" && event.payload?.externalStockLoanId === issueId);
      assert.equal(movements.length, 2);
    });
});

test("16. operational reset rejects stale terminal writes and exposes the new epoch", async () => {
  const terminal = await activateTestTerminal("Reset Epoch Till", "b_sip");
  const resetEpoch = `reset-${Date.now()}`;
  const staleEventId = `stale-reset-expense-${Date.now()}`;
  const freshEventId = `fresh-reset-expense-${Date.now()}`;
  const now = Date.now();

  try {
    await pool.query(
      `INSERT INTO records
        (id, type, branch_id, device_id, updated_at, server_ts, deleted, payload)
       VALUES ($1, 'systemReset', NULL, NULL, $2, $2, false, $3::jsonb)
       ON CONFLICT (type, id) DO UPDATE SET
         branch_id = NULL,
         device_id = NULL,
         updated_at = EXCLUDED.updated_at,
         server_ts = EXCLUDED.server_ts,
         deleted = false,
         payload = EXCLUDED.payload`,
      ["operational-reset", now, JSON.stringify({ resetEpoch })]
    );

    const stale = await withTerminalAuth(request(app).post("/api/sync/push"), terminal)
      .send({
        events: [{
          id: staleEventId,
          type: "expense",
          branchId: "b_sip",
          clientTs: now,
          payload: { branchId: "b_sip", amountCents: 100, category: "Other" },
        }],
      })
      .expect(409);

    assert.equal(stale.body.error, "operational_reset_required");
    assert.equal(stale.body.resetEpoch, resetEpoch);
    const rejectedWrite = await pool.query("SELECT id FROM records WHERE id = $1", [staleEventId]);
    assert.equal(rejectedWrite.rowCount, 0);

    const accepted = await withTerminalAuth(request(app).post("/api/sync/push"), terminal)
      .send({
        resetEpoch,
        events: [{
          id: freshEventId,
          type: "expense",
          branchId: "b_sip",
          clientTs: now + 1,
          payload: { branchId: "b_sip", amountCents: 100, category: "Other" },
        }],
      })
      .expect(200);

    assert.deepEqual(accepted.body.accepted, [freshEventId]);
    assert.equal(accepted.body.resetEpoch, resetEpoch);
    const acceptedWrite = await pool.query("SELECT id FROM records WHERE id = $1", [freshEventId]);
    assert.equal(acceptedWrite.rowCount, 1);

    const pull = await withTerminalAuth(request(app).get("/api/sync/pull"), terminal).expect(200);
    assert.equal(pull.body.resetEpoch, resetEpoch);
  } finally {
    await pool.query("DELETE FROM records WHERE id = $1", [staleEventId]);
    await pool.query("DELETE FROM records WHERE id = $1", [freshEventId]);
    await pool.query("DELETE FROM records WHERE type = 'systemReset' AND id = 'operational-reset'");
  }
});

test("admin write-offs persist and sync separately from payments", async () => {
  const cashierId = "cashier-write-off-disabled";
  await pool.query(
    `INSERT INTO credentials (id, kind, name, branch_id, rights, password_hash, status)
     VALUES ($1, 'cashier', 'Write-off Cashier', 'b_sip', '{}'::jsonb, $2, 'inactive')`,
    [cashierId, await bcrypt.hash("Cashier@123", 10)]
  );
  const invoices = ["first", "second", "recent", "open"].map((suffix) => ({
    id: `invoice-write-off-test-${suffix}`,
    type: "invoice",
    branchId: "b_sip",
    payload: { totalCents: 12500, paidCents: 2500, status: suffix === "open" ? "open" : "debt",
      ts: Date.now() + (suffix === "first" ? -91 : suffix === "open" ? 1 : -1) * 864e5,
      ...(suffix === "second" || suffix === "open" ? { cashierId } : {}),
      items: [{ productId: "line-void-write-off-product", qty: 2, priceCents: 5000 }] },
  }));
  const writeOffs = invoices.map(({ id, branchId }, index) => ({
    id: `invoiceWriteOff:${id}`,
    type: "invoiceWriteOff",
    branchId,
    payload: { invoiceId: id, amountCents: index === 0 ? 5000 : 10000, reason: "Shop sale" },
  }));
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: invoices }).expect(200)
    .expect(({ body }) => assert.equal(body.accepted.length, invoices.length));
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [writeOffs[1], writeOffs[2]], atomicWriteOff: true }).expect(409)
    .expect(({ body }) => assert.equal(body.rejected[0]?.reason, "invoice_write_off_ineligible"));
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [writeOffs[3]], atomicWriteOff: true }).expect(409)
    .expect(({ body }) => assert.equal(body.rejected[0]?.reason, "invoice_write_off_ineligible"));
  const voidRequest = {
    id: "line-void-write-off-request",
    type: "invoiceLineVoidRequest",
    branchId: "b_sip",
    payload: { invoiceId: invoices[0].id, lineIndex: 0, qty: 1, reason: "Item returned" },
  };
  const voidDecision = {
    ...voidRequest, id: "line-void-write-off-decision", type: "invoiceLineVoidDecision",
    payload: { ...voidRequest.payload, requestId: voidRequest.id, decision: "approved" },
  };
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [voidRequest, voidDecision] }).expect(200)
    .expect(({ body }) => assert.deepEqual(body.accepted, [voidRequest.id, voidDecision.id]));
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: writeOffs.slice(0, 2), atomicWriteOff: true }).expect(200)
    .expect(({ body }) => assert.deepEqual(body.accepted, writeOffs.slice(0, 2).map(({ id }) => id)));
  await withAdminSession(request(app).get("/api/sync/pull?since=0"))
    .expect(200).expect(({ body }) => {
      for (const invoice of invoices.slice(0, 2)) {
        assert.equal(body.events.find(({ id }) => id === invoice.id)?.payload.paidCents, 2500);
        const writeOff = body.events.find(({ id }) => id === `invoiceWriteOff:${invoice.id}`);
        assert.equal(writeOff?.payload.amountCents, writeOffs.find(({ payload }) => payload.invoiceId === invoice.id).payload.amountCents);
        assert.equal(writeOff?.payload.reason, "Shop sale");
        assert.equal(writeOff?.branchId, "b_sip");
      }
    });
});

test("branch status blocks new sales and transfers until re-enabled", async () => {
  const branchId = "b_branch_status_test";
  const setBranchStatus = async (active) => {
    await withAdminSession(request(app).post("/api/sync/push"))
      .send({ events: [{ id: branchId, type: "branch", branchId, payload: { name: "Status test", active } }] })
      .expect(200).expect(({ body }) => assert.deepEqual(body.accepted, [branchId]));
  };
  const invoice = { id: "invoice-branch-status-test", type: "invoice", branchId,
    payload: { totalCents: 1000, paidCents: 0 } };
  const transfer = { id: "transfer-branch-status-test", type: "stockTransferRequest", branchId: "b_sip",
    payload: { fromBranchId: "b_sip", toBranchId: branchId } };
  await setBranchStatus(false);
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [invoice, transfer] }).expect(200)
    .expect(({ body }) => {
      assert.deepEqual(body.accepted, []);
      assert.deepEqual(body.rejected.map(({ reason }) => reason), ["branch_disabled", "branch_disabled"]);
    });
  await setBranchStatus(true);
  await withAdminSession(request(app).post("/api/sync/push"))
    .send({ events: [invoice] }).expect(200)
    .expect(({ body }) => assert.deepEqual(body.accepted, [invoice.id]));
});

test("emergency browser checkout requires active access and saves a sale once", async () => {
  const cashierId = "emergency-cashier-test";
  const productId = "emergency-product-test";
  const branchId = "b_cpt";
  await pool.query(
    `INSERT INTO credentials (id, kind, name, pin_hash, branch_id, rights, status)
     VALUES ($1, 'cashier', 'Emergency Cashier', $2, $3, '{}'::jsonb, 'active')`,
    [cashierId, await bcrypt.hash("7348", 10), branchId]
  );
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [
    { id: branchId, type: "branch", branchId, payload: { id: branchId, name: "Cape Town", active: true } },
    { id: productId, type: "product", payload: { id: productId, name: "Emergency Product", sku: "EMG-TEST", priceCents: 1000 } },
    { id: "emergency-stock-test", type: "stockMovement", branchId, payload: { productId, branchId, qty: 2 } },
  ] }).expect(200).expect(({ body }) => assert.equal(body.accepted.length, 3));
  const signIn = (pin) => request(app).post("/api/auth/cape-town-cashier/login").send({ identifier: cashierId, pin });
  await signIn("7348").expect(403);
  await withAdminSession(request(app).post("/api/sync/emergency-cashier/access"))
    .send({ cashierIds: [cashierId], minutes: 60 }).expect(200);
  await signIn("0000").expect(401);
  const { body: login } = await signIn("7348").expect(200);
  const { isoCBOR } = await import("@simplewebauthn/server/helpers");
  const rpOrigin = "https://visionarypos.cloud";
  const passkeyCall = (route) => request(app).post("/api/auth/cape-town-cashier/passkey/" + route).set("Origin", rpOrigin);
  await passkeyCall("register-options").send({}).expect(403);
  await passkeyCall("sign-in-options").set("Origin", "https://example.org").send({}).expect(403);
  const { body: registration } = await passkeyCall("register-options").set("X-Session-Token", login.sessionToken).send({}).expect(200);
  assert.equal(registration.options.authenticatorSelection.userVerification, "required");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const key = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
  const credentialBytes = crypto.randomBytes(32);
  const credentialId = credentialBytes.toString("base64url");
  const rpHash = crypto.createHash("sha256").update("visionarypos.cloud").digest();
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: rpOrigin, crossOrigin: false }));
  const attested = Buffer.concat([rpHash, Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, credentialBytes.length]), credentialBytes, key]);
  const attestationObject = Buffer.from(isoCBOR.encode(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", attested]])));
  await passkeyCall("register").set("X-Session-Token", login.sessionToken).send({
    challengeId: registration.challengeId,
    credential: { id: credentialId, rawId: credentialId, type: "public-key", clientExtensionResults: {},
      response: { attestationObject: attestationObject.toString("base64url"),
        clientDataJSON: clientData("webauthn.create", registration.options.challenge).toString("base64url") } }
  }).expect(200).expect({ ok: true });
  const { body: assertion } = await passkeyCall("sign-in-options").send({}).expect(200);
  const signedData = clientData("webauthn.get", assertion.options.challenge);
  const authenticatorData = Buffer.concat([rpHash, Buffer.from([0x05, 0, 0, 0, 1])]);
  const signature = crypto.sign("sha256", Buffer.concat([authenticatorData, crypto.createHash("sha256").update(signedData).digest()]), privateKey);
  const signedRequest = { challengeId: assertion.challengeId,
    credential: { id: credentialId, rawId: credentialId, type: "public-key", clientExtensionResults: {},
      response: { authenticatorData: authenticatorData.toString("base64url"), clientDataJSON: signedData.toString("base64url"),
        signature: signature.toString("base64url"), userHandle: registration.options.user.id } } };
  const { body: passkeyLogin } = await passkeyCall("sign-in").send(signedRequest).expect(200);
  assert.equal(passkeyLogin.account.id, cashierId);
  await passkeyCall("sign-in").send(signedRequest).expect(400);
  await passkeyCall("register-options").set("X-Session-Token", passkeyLogin.sessionToken).send({}).expect(403);

  const mpesa = (branch) => request(app).get("/api/integrations/kopokopo/cape-town-cashier/transactions")
    .query({ branchId: branch }).set("X-Session-Token", login.sessionToken);
  await mpesa("b_sip").expect(403);
  await mpesa("b_cpt").expect(200).expect(({ body }) => assert.ok(Array.isArray(body.transactions)));
  const call = (method, suffix) => request(app)[method]("/api/sync/emergency-cashier/" + suffix)
    .set("X-Session-Token", login.sessionToken);
  const body = { requestId: "4bc5750b-253b-45fd-a416-a474101535bd", serviceType: "dine_in", paymentMethod: "cash",
    customerName: "Walk-in", items: [{ productId, qty: 2, priceCents: 1000 }] };
  await call("post", "access").send({ cashierIds: [cashierId], minutes: 60 }).expect(401);
  await call("get", "catalog").expect(200).expect(({ body }) => {
    assert.equal(body.products.find((product) => product.id === productId)?.stockQty, 2);
  });
  await call("post", "checkout").send({ ...body, serviceType: "takeaway" }).expect(409);
  await call("post", "checkout").send({ ...body, items: [{ productId, qty: 2, priceCents: 1 }] }).expect(409);
  const { body: receipt } = await call("post", "checkout").send(body).expect(200);
  assert.equal(receipt.paidCents, 2000);
  await call("post", "checkout").send(body).expect(200).expect(receipt);
  await call("post", "checkout").send({ ...body, requestId: "8a9af606-a074-4173-8163-6d2213894a7a" }).expect(409);
  await call("get", "catalog").expect(200).expect(({ body }) => {
    assert.equal(body.products.find((product) => product.id === productId)?.stockQty, 0);
  });
  await request(app).post("/api/sync/push").set("Authorization", `Bearer ${state.tokenC}`).send({
    atomicCheckout: true,
    events: [
      { id: "emergency-terminal-overlap", type: "invoice", branchId, payload: { totalCents: 1000 } },
      { id: "emergency-terminal-overlap-stock", type: "stockMovement", branchId,
        payload: { invoiceId: "emergency-terminal-overlap", productId, branchId, qty: -1 } },
    ],
  }).expect(409).expect(({ body }) => assert.equal(body.rejected[0]?.reason, "emergency_stock_changed"));
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [{
    id: "emergency-mpesa-stock-test", type: "stockMovement", branchId, payload: { productId, branchId, qty: 4 },
  }] }).expect(200);
  const mpesaSale = { ...body, requestId: "50146401-10c0-488a-8481-df99c411743a",
    paymentMethod: "mpesa_receipt", reference: "E128" };
  await call("post", "checkout").send(mpesaSale).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_pending"));
  await pool.query(
    `INSERT INTO kopokopo_transactions
      (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id, payer_name)
     VALUES ($1, $2, $3, 'E128', 2000, 'KES', 'Received', $4, 'Till Payer')`,
    ["cape-payment-test", "cape-webhook-test", "TESTCAPE128", branchId]
  );
  await pool.query(
    `INSERT INTO kopokopo_transactions (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id)
     VALUES ('cape-duplicate-suffix', 'cape-duplicate-event', 'ANOTHERE128', 'E128', 2000, 'KES', 'Received', $1)`, [branchId]
  );
  await call("post", "checkout").send(mpesaSale).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_ambiguous"));
  await pool.query("DELETE FROM kopokopo_transactions WHERE id = 'cape-duplicate-suffix'");
  await call("post", "receipt-preview").send({ reference: "E128", totalCents: 2000 }).expect(200).expect({ customerName: "Till Payer", paymentCents: 2000 });
  const { body: mpesaReceipt } = await call("post", "checkout").send(mpesaSale).expect(200);
  assert.equal(mpesaReceipt.paidCents, 2000);
  assert.equal(mpesaReceipt.transactionId, "cape-payment-test");
  await call("post", "receipt-preview").send({ reference: "E128", totalCents: 1000 }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_used"));
  await call("post", "checkout").send(mpesaSale).expect(200).expect(mpesaReceipt);
  await call("post", "checkout").send({ ...mpesaSale, requestId: "448bd379-e516-4253-b0f0-d5ac75138dd5" }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_used"));
  const promptSale = { ...body, requestId: "a00bcaa1-107f-4c78-8697-ea4edd296092", paymentMethod: "mpesa_prompt" };
  await call("post", "mpesa-prompt").send({ ...promptSale, phoneNumber: "0712345678" }).expect(410)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_unavailable"));
  const promptKey = "cape-pos:" + crypto.createHash("sha256").update(cashierId + ":" + promptSale.requestId).digest("hex");
  await call("post", "checkout").send(promptSale).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_pending"));
  await pool.query(
    `INSERT INTO kopokopo_transactions
      (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id)
     VALUES ('cape-prompt-payment', 'cape-prompt-event', 'TESTCAPE129', 'E129', 2000, 'KES', 'Received', $1)`, [branchId]
  );
  await pool.query(
    `INSERT INTO kopokopo_incoming_payment_requests
      (id, idempotency_key, branch_id, till_number, amount_cents, status, provider_transaction_id, expires_at, created_by)
     VALUES ('cape-prompt-request', $1, $2, '123456', 2000, 'failed', 'cape-prompt-payment', $3, $4)`,
    [promptKey, branchId, new Date(Date.now() + 60_000), cashierId]
  );
  await pool.query("UPDATE kopokopo_incoming_payment_requests SET last_error = 'kopokopo_prompt_setup' WHERE id = 'cape-prompt-request'");
  await call("post", "checkout").send(promptSale).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_prompt_setup"));
  await pool.query("UPDATE kopokopo_incoming_payment_requests SET status = 'completed', last_error = NULL WHERE id = 'cape-prompt-request'");
  await call("post", "checkout").send(promptSale).expect(200).expect(({ body }) => assert.equal(body.paidCents, 2000));
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [
    { id: "cape-sales-debt", type: "invoice", branchId, payload: {
      cashierId, totalCents: 3000, paidCents: 500, status: "debt", ts: Date.now() - 2 * 864e5,
    } },
    { id: "cape-sales-other-cashier", type: "invoice", branchId, payload: {
      cashierId: "another-cashier", totalCents: 9000, ts: Date.now(),
    } },
  ] }).expect(200).expect(({ body }) => assert.equal(body.accepted.length, 2));
  await call("get", "sales").expect(200).expect(({ body }) => {
    assert.equal(body.invoices.find((invoice) => invoice.number === mpesaReceipt.number)?.customerName, "Till Payer");
    assert.equal(body.totals.salesCents, 6000);
    assert.equal(body.totals.paidCents, 6000);
    assert.equal(body.totals.debtCents, 2500);
    assert.equal(body.debts[0].id, "cape-sales-debt");
    assert.ok(!body.invoices.some((invoice) => invoice.id === "cape-sales-other-cashier"));
  });
  const voidRequest = { invoiceId: "inv-emergency-" + mpesaSale.requestId, reason: "Wrong order" };
  await call("post", "void-request").send({ ...voidRequest, invoiceId: "cape-sales-other-cashier" }).expect(404);
  const { body: createdVoidRequest } = await call("post", "void-request").send(voidRequest).expect(201);
  await call("post", "void-request").send(voidRequest).expect(409)
    .expect(({ body }) => assert.equal(body.error, "void_request_already_pending"));
  await call("get", "sales").expect(200).expect(({ body }) => {
    assert.equal(body.invoices.find((invoice) => invoice.id === voidRequest.invoiceId)?.voidRequestPending, true);
  });
  await call("get", "sales").query({ paymentStatus: "partial" }).expect(200).expect(({ body }) => {
    assert.deepEqual(body.invoices.map((invoice) => invoice.id), ["cape-sales-debt"]);
    assert.equal(body.invoiceCount, 1);
    assert.equal(body.totals.salesCents, 6000);
  });
  await call("get", "sales").query({ paymentStatus: "paid" }).expect(200).expect(({ body }) => {
    assert.equal(body.invoiceCount, 3);
    assert.ok(body.invoices.every((invoice) => invoice.status === "Paid"));
  });
  await call("get", "sales").query({ paymentStatus: "unpaid" }).expect(200).expect(({ body }) => {
    assert.equal(body.invoiceCount, 0);
  });
  const closeId = "cape-cashier-business-day-test";
  const closedAt = Date.now() - 864e5;
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [{
    id: closeId, type: "endOfDay", branchId,
    payload: { branchId, periodStartedAt: closedAt - 2 * 864e5, periodEndedAt: closedAt, ts: closedAt },
  }] }).expect(200).expect(({ body }) => assert.ok(body.accepted.includes(closeId)));
  await call("get", "catalog").expect(200).expect(({ body }) => {
    assert.ok(body.businessDays.some((period) => period.id === closeId));
  });
  await call("get", "sales").query({ businessDay: closeId }).expect(200).expect(({ body }) => {
    assert.deepEqual(body.invoices.map((invoice) => invoice.id), ["cape-sales-debt"]);
  });
  await call("get", "sales").query({ offset: 1 }).expect(200).expect(({ body }) => {
    assert.equal(body.invoiceCount, 4);
    assert.equal(body.invoices.length, 3);
  });
  await call("get", "sales").query({ businessDay: "current" }).expect(200).expect(({ body }) => {
    assert.equal(body.invoices.length, 3);
  });
  await pool.query(
    `INSERT INTO kopokopo_transactions
      (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id)
     VALUES ('cape-partial-payment', 'cape-partial-event', 'CAPEPA1234', '1234', 500, 'KES', 'Received', $1)`, [branchId]
  );
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [{
    id: "cape-partial-stock", type: "stockMovement", branchId, payload: { productId, branchId, qty: 2 },
  }] }).expect(200);
  const partialSale = { ...mpesaSale, reference: "1234", requestId: "4f99bbed-9e56-4135-bde9-d95671141438" };
  await call("post", "checkout").send(partialSale).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_amount_changed"));
  const approvedPartial = { ...partialSale, approvedPaymentCents: 500 };
  const { body: partialReceipt } = await call("post", "checkout").send(approvedPartial).expect(200);
  assert.equal(partialReceipt.paidCents, 500);
  await call("post", "checkout").send(approvedPartial).expect(200).expect(partialReceipt);
  await call("get", "sales").expect(200).expect(({ body }) => {
    const invoice = body.invoices.find((entry) => entry.number === partialReceipt.number);
    assert.equal(invoice.status, "Partly paid");
    assert.equal(invoice.outstandingCents, 1500);
  });
  await pool.query(
    `INSERT INTO kopokopo_transactions
      (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id, payer_name)
     VALUES ('cape-invoice-balance', 'cape-invoice-balance-event', 'CAPEBAB456', 'B456', 1500, 'KES', 'Received', $1, 'Verified Payer')`, [branchId]
  );
  const invoicePayment = { invoiceId: "inv-emergency-" + partialSale.requestId, reference: "B456",
    requestId: "9c023b87-8d34-4898-a870-1818f146b79d", expectedBalanceCents: 1500, approvedPaymentCents: 1500 };
  await call("post", "invoice-payment").send({ ...invoicePayment, invoiceId: "cape-sales-other-cashier" }).expect(404);
  await call("post", "invoice-payment").send({ ...invoicePayment, expectedBalanceCents: 1600 }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_invoice_balance_changed"));
  const { body: settled } = await call("post", "invoice-payment").send(invoicePayment).expect(200);
  assert.equal(settled.paidCents, 2000);
  assert.equal(settled.number, partialReceipt.number);
  await call("post", "invoice-payment").send(invoicePayment).expect(200).expect(settled);
  await call("get", "sales").expect(200).expect(({ body }) => {
    const invoice = body.invoices.find((entry) => entry.id === invoicePayment.invoiceId);
    assert.equal(invoice.status, "Paid");
    assert.equal(invoice.outstandingCents, 0);
    assert.equal(invoice.customerName, "Verified Payer");
  });
  // The active business day crosses midnight, so both terminal and web sales
  // after the last close must be included even when their calendar dates differ.
  const { businessDateValue, businessDateTimeBoundary } = await import("../frontend/src/admin/businessTime.js");
  const midnight = Date.parse(businessDateTimeBoundary(businessDateValue() + "T00:00"));
  const overnightSaleAt = midnight - 1;
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [{
    id: "cape-overnight-terminal", type: "invoice", branchId, clientTs: overnightSaleAt,
    payload: { cashierId, branchId, ts: overnightSaleAt, serviceType: "dine_in", totalCents: 1705000, paidCents: 1705000 },
  }] }).expect(200).expect(({ body }) => assert.ok(body.accepted.includes("cape-overnight-terminal")));
  await call("get", "sales").query({ businessDay: "current" }).expect(200).expect(({ body }) => {
    assert.ok(body.invoices.some((entry) => entry.id === "cape-overnight-terminal"));
    assert.ok(body.invoices.some((entry) => entry.id === invoicePayment.invoiceId));
    assert.ok(!body.invoices.some((entry) => entry.id === "cape-sales-debt"));
    assert.equal(body.totals.dineInCents, body.invoices.filter((entry) => entry.serviceType === "dine_in")
      .reduce((total, entry) => total + entry.totalCents, 0));
    assert.equal(body.totals.salesCents, body.invoices.reduce((total, entry) => total + entry.totalCents, 0));
  });
  await pool.query("UPDATE kopokopo_transactions SET origination_time = $1 WHERE id = $2",
    [new Date(Date.now() - 48 * 60 * 60_000), "cape-payment-test"]);
  await call("post", "receipt-preview").send({ reference: "E128", totalCents: 2000 }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_pending"));
  const approveWebVoid = { id: "cape-web-void-approved", type: "invoiceVoidDecision", branchId,
    payload: { ...voidRequest, requestId: createdVoidRequest.id, decision: "approved" } };
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [approveWebVoid] }).expect(200)
    .expect(({ body }) => assert.ok(body.accepted.includes(approveWebVoid.id)));
  await call("post", "receipt-preview").send({ reference: "E128", totalCents: 2000 })
    .expect(200).expect({ customerName: "Till Payer", paymentCents: 2000 });
  const reusedSale = { ...mpesaSale, requestId: "ab9b8155-5b39-47c9-9edf-43e563882012" };
  await call("post", "checkout").send(reusedSale).expect(200)
    .expect(({ body }) => assert.equal(body.transactionId, "cape-payment-test"));
  await call("post", "receipt-preview").send({ reference: "E128", totalCents: 2000 }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_used"));
  const desktop = await activateTestTerminal("Cape Town Verified Payment Till", branchId);
  const otherDesktop = await activateTestTerminal("Cape Town Other Payment Till", branchId);
  const { body: desktopLogin } = await withTerminalAuth(request(app).post("/api/auth/login"), desktop, "2.0.99")
    .send({ identifier: cashierId, pin: "7348", branchId }).expect(200);
  const desktopCall = (route, terminal = desktop, token = desktopLogin.sessionToken) =>
    withTerminalAuth(request(app).post("/api/sync/terminal-cashier/" + route), terminal, "2.0.99")
      .set("X-Session-Token", token);
  await desktopCall("receipt-preview", otherDesktop).send({ reference: "E128", totalCents: 2000 }).expect(401);
  await desktopCall("receipt-preview", desktop, login.sessionToken).send({ reference: "E128", totalCents: 2000 }).expect(401);
  await desktopCall("receipt-preview").send({ reference: "E128", totalCents: 2000 }).expect(409)
    .expect(({ body }) => assert.equal(body.error, "emergency_mpesa_used"));
  await pool.query(
    "INSERT INTO kopokopo_transactions (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id, payer_name) VALUES ('cape-terminal-pay', 'cape-terminal-pay-event', 'CAPECODET987', 'T987', 750, 'KES', 'Received', $1, 'Terminal Payer')",
    [branchId]
  );
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [
    { id: "cape-terminal-payment-stock", type: "stockMovement", branchId, payload: { productId, branchId, qty: 2 } },
  ] }).expect(200);
  const terminalSale = { ...mpesaSale, requestId: "b8d9056b-a35c-4dc3-a9fc-21e40042fe33",
    reference: "T987", approvedPaymentCents: 750 };
  const { body: terminalReceipt } = await desktopCall("checkout").send(terminalSale).expect(200);
  assert.equal(terminalReceipt.paidCents, 750);
  assert.equal(terminalReceipt.customerName, "Terminal Payer");
  await desktopCall("checkout").send(terminalSale).expect(200).expect(terminalReceipt);
  await call("get", "sales").expect(200).expect(({ body }) => {
    assert.ok(body.invoices.some((invoice) => invoice.number === terminalReceipt.number && invoice.outstandingCents === 1250));
  });
  await pool.query(
    "INSERT INTO kopokopo_transactions (id, webhook_event_id, reference, reference_last4, amount_cents, currency, status, branch_id, payer_name) VALUES ('cape-terminal-balance', 'cape-terminal-balance-event', 'CAPECODET988', 'T988', 1750, 'KES', 'Received', $1, 'Terminal Payer')",
    [branchId]
  );
  const terminalSettlement = { invoiceId: "inv-emergency-" + terminalSale.requestId, reference: "T988",
    requestId: "94e291a2-7b6f-4201-9a8f-b504e5ede1d7", expectedBalanceCents: 1250, approvedPaymentCents: 1250 };
  await desktopCall("receipt-preview").send({ reference: "T988", totalCents: 1250 })
    .expect(200).expect({ customerName: "Terminal Payer", paymentCents: 1250 });
  await desktopCall("invoice-payment").send(terminalSettlement).expect(200)
    .expect(({ body }) => assert.equal(body.paidCents, 2000));
  await call("get", "sales").expect(200).expect(({ body }) => {
    assert.ok(body.invoices.some((invoice) => invoice.number === terminalReceipt.number && invoice.status === "Paid"));
  });
  const desktopVoid = { invoiceId: terminalSettlement.invoiceId, reason: "Wrong invoice entry" };
  await desktopCall("void-request", otherDesktop).send(desktopVoid).expect(401);
  await desktopCall("void-request").send({ ...desktopVoid, invoiceId: "cape-sales-other-cashier" }).expect(404);
  const { body: desktopVoidRequest } = await desktopCall("void-request").send(desktopVoid).expect(201);
  await desktopCall("invoice-payment").send(terminalSettlement).expect(200)
    .expect(({ body }) => assert.equal(body.paidCents, 2000));
  await desktopCall("receipt-preview").send({ reference: "T988", totalCents: 1250 })
    .expect(200).expect({ customerName: "Terminal Payer", paymentCents: 500 });
  const approveDesktopVoid = { id: "cape-desktop-void-approved", type: "invoiceVoidDecision", branchId,
    payload: { ...desktopVoid, requestId: desktopVoidRequest.id, decision: "approved" } };
  await withAdminSession(request(app).post("/api/sync/push")).send({ events: [approveDesktopVoid] }).expect(200)
    .expect(({ body }) => assert.ok(body.accepted.includes(approveDesktopVoid.id)));
  await desktopCall("receipt-preview").send({ reference: "T987", totalCents: 750 }).expect(200);
  await desktopCall("receipt-preview").send({ reference: "T988", totalCents: 1750 })
    .expect(200).expect({ customerName: "Terminal Payer", paymentCents: 1750 });
  await request(app).get("/api/sync/pull").set("X-Session-Token", login.sessionToken).expect(401);
  await withAdminSession(request(app).post("/api/sync/emergency-cashier/access"))
    .send({ cashierIds: [], minutes: 0 }).expect(200);
  await mpesa("b_cpt").expect(403);
  await call("get", "sales").expect(403);
  await call("get", "catalog").expect(403);
  await call("post", "checkout").send(body).expect(200).expect(receipt);
  await withAdminSession(request(app).post("/api/sync/emergency-cashier/access"))
    .send({ cashierIds: [cashierId], minutes: 60 }).expect(200);
  await call("get", "catalog").expect(403);
  await signIn("7348").expect(200);
  for (let attempt = 0; attempt < 5; attempt += 1) await signIn("0000").expect(401);
  await signIn("7348").expect(429);
});
