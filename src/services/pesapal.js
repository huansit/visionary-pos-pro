import { randomUUID } from "node:crypto";
import { runtimeConfig } from "../config.js";

const baseUrl = "https://cybqa.pesapal.com/pesapalv3/api";

export function pesapalSandboxEnabled() {
  return runtimeConfig.mode === "test" && process.env.PESAPAL_SANDBOX_ENABLED === "1";
}

async function request(path, { body, token } = {}) {
  const response = await fetch(baseUrl + path, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/json",
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const result = await response.json();
  if (!response.ok || result.error) throw new Error("pesapal_provider_error");
  return result;
}

async function sandboxToken() {
  const consumer_key = process.env.PESAPAL_SANDBOX_CONSUMER_KEY?.trim();
  const consumer_secret = process.env.PESAPAL_SANDBOX_CONSUMER_SECRET?.trim();
  if (!pesapalSandboxEnabled() || !consumer_key || !consumer_secret) throw new Error("pesapal_sandbox_not_configured");
  const { token } = await request("/Auth/RequestToken", { body: { consumer_key, consumer_secret } });
  if (!token) throw new Error("pesapal_provider_error");
  return token;
}

function sandboxUrl(path) {
  return new URL("/api/sync/pesapal-sandbox/" + path, runtimeConfig.publicAppUrl).href;
}

export async function registerPesapalSandboxIpn() {
  return request("/URLSetup/RegisterIPN", {
    token: await sandboxToken(),
    body: { url: sandboxUrl("ipn"), ipn_notification_type: "POST" },
  });
}

export async function createPesapalSandboxCheckout({ amountCents, email }) {
  const notificationId = process.env.PESAPAL_SANDBOX_NOTIFICATION_ID?.trim();
  if (!notificationId) throw new Error("pesapal_sandbox_not_configured");
  const reference = "vp-sandbox-" + randomUUID();
  const result = await request("/Transactions/SubmitOrderRequest", {
    token: await sandboxToken(),
    body: {
      id: reference,
      currency: "KES",
      amount: amountCents / 100,
      description: "VisionPOS Cape Town invoice sandbox test",
      callback_url: sandboxUrl("return"),
      notification_id: notificationId,
      billing_address: { email_address: email, country_code: "KE" },
    },
  });
  const checkoutUrl = new URL(result.redirect_url);
  if (checkoutUrl.origin !== new URL(baseUrl).origin || !result.order_tracking_id) {
    throw new Error("pesapal_provider_error");
  }
  return { reference, trackingId: result.order_tracking_id, checkoutUrl: checkoutUrl.href };
}

export async function checkPesapalSandboxCheckout(trackingId) {
  return request("/Transactions/GetTransactionStatus?" + new URLSearchParams({ orderTrackingId: trackingId }), {
    token: await sandboxToken(),
  });
}
