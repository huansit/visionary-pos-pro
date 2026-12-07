import React, { useEffect, useState } from "react";

const DISMISS_KEY = "visionpos:pwa-install-dismissed-at";
const DISMISS_FOR_MS = 7 * 24 * 60 * 60 * 1000;

function isInstalled() {
  return window.matchMedia?.("(display-mode: standalone)")?.matches
    || window.navigator.standalone === true;
}

function recentlyDismissed(key) {
  try {
    const dismissedAt = Number(window.localStorage.getItem(key) || 0);
    return dismissedAt > 0 && Date.now() - dismissedAt < DISMISS_FOR_MS;
  } catch {
    return false;
  }
}

export default function PwaInstallPrompt({ capeTownCashier = false, supervisor = false }) {
  const appName = supervisor ? "Cape Town Supervisor" : capeTownCashier ? "Cape Town Cashier" : "VisionPOS";
  const icon = supervisor || capeTownCashier ? "/icons/cape-town-cashier-192.png" : "/icons/visionpos-192.png";
  const dismissKey = supervisor ? DISMISS_KEY + ":supervisor" : capeTownCashier ? DISMISS_KEY + ":cape-town" : DISMISS_KEY;
  const [installEvent, setInstallEvent] = useState(null);
  const [show, setShow] = useState(false);
  const [installHelp, setInstallHelp] = useState("");

  useEffect(() => {
    if (isInstalled() || recentlyDismissed(dismissKey)) return undefined;

    const { userAgent, platform, maxTouchPoints } = window.navigator;
    const isIos = /iphone|ipad|ipod/i.test(userAgent || "") || (platform === "MacIntel" && maxTouchPoints > 1);
    const isAndroidCapeTown = (capeTownCashier || supervisor) && /android/i.test(userAgent || "");
    const onInstallReady = (event) => {
      event.preventDefault();
      setInstallEvent(event);
      setShow(true);
    };
    const onInstalled = () => {
      window.clearTimeout(helpTimer);
      setInstallEvent(null);
      setShow(false);
    };

    window.addEventListener("beforeinstallprompt", onInstallReady);
    window.addEventListener("appinstalled", onInstalled);
    const helpTimer = isIos || isAndroidCapeTown
      ? window.setTimeout(() => {
          if (isInstalled()) return;
          setInstallHelp(isIos ? "ios" : "android");
          setShow(true);
        }, 1200)
      : null;

    return () => {
      window.removeEventListener("beforeinstallprompt", onInstallReady);
      window.removeEventListener("appinstalled", onInstalled);
      if (helpTimer) window.clearTimeout(helpTimer);
    };
  }, [capeTownCashier, supervisor, dismissKey]);

  const dismiss = () => {
    try {
      window.localStorage.setItem(dismissKey, String(Date.now()));
    } catch {
      // The prompt can still be dismissed when private storage is unavailable.
    }
    setShow(false);
  };

  const install = async () => {
    if (!installEvent) {
      return;
    }
    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      if (choice?.outcome === "accepted") setShow(false);
    } catch {
      setShow(false);
    } finally {
      setInstallEvent(null);
    }
  };

  if (!show) return null;

  return (
    <aside style={styles.prompt} role="dialog" aria-label={"Install " + appName}>
      <button type="button" onClick={dismiss} aria-label="Dismiss install prompt" title="Dismiss" style={styles.close}>×</button>
      <img src={icon} alt="" width="46" height="46" style={styles.icon} />
      <div style={styles.copy}>
        <strong style={styles.title}>Install {appName}</strong>
        <span style={styles.text}>
          {installEvent || !installHelp ? "Open from your home screen or desktop."
            : installHelp === "ios" ? "In Safari, tap Share, then Add to Home Screen. Turn on Open as Web App if shown."
            : "In Chrome, open the menu and tap Install app or Add to Home screen."}
        </span>
      </div>
      {installEvent && (
        <button type="button" onClick={install} style={styles.install}>Install app</button>
      )}
    </aside>
  );
}

const styles = {
  prompt: {
    position: "fixed",
    zIndex: 100000,
    right: "max(12px, env(safe-area-inset-right))",
    bottom: "max(12px, env(safe-area-inset-bottom))",
    width: "min(360px, calc(100vw - 24px))",
    boxSizing: "border-box",
    display: "grid",
    gridTemplateColumns: "46px minmax(0, 1fr)",
    gap: "10px 12px",
    alignItems: "center",
    padding: "14px",
    border: "1px solid rgba(94, 188, 202, .42)",
    borderRadius: "8px",
    color: "#f8fafc",
    background: "#111b24",
    boxShadow: "0 18px 48px rgba(2, 8, 23, .36)",
    fontFamily: "Inter, system-ui, sans-serif",
  },
  close: {
    position: "absolute",
    top: "6px",
    right: "8px",
    width: "30px",
    height: "30px",
    padding: 0,
    border: 0,
    color: "#94a3b8",
    background: "transparent",
    fontSize: "24px",
    lineHeight: 1,
    cursor: "pointer",
  },
  icon: { borderRadius: "8px" },
  copy: { display: "grid", gap: "3px", minWidth: 0, paddingRight: "24px" },
  title: { fontSize: "15px", lineHeight: 1.25 },
  text: { color: "#bac5d1", fontSize: "12px", lineHeight: 1.4 },
  install: {
    gridColumn: "1 / -1",
    minHeight: "42px",
    border: 0,
    borderRadius: "6px",
    color: "#071116",
    background: "#67d4dc",
    fontSize: "13px",
    fontWeight: 800,
    cursor: "pointer",
  },
};
