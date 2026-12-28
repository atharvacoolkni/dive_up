import { TelegramClient, Api, sessions } from "teleproto";
import QR from "qrcode";
import { source, destination, delay } from "./engine.mjs";
import { Drive, folderType } from "./drive.mjs";
import { backup, channelFor, forget } from "./backup.mjs";
const $ = (id) => document.getElementById(id);
const settings = { ...PUBLISHER };
import { saveProfile, loadProfile, erase } from "./profile.mjs";
const changes = new BroadcastChannel("driveup-account-events");
changes.onmessage = (event) => {
  if (event.data === "cleared") {
    remember = false;
    run?.abort();
    location.reload();
  }
};
const driveScope = "https://www.googleapis.com/auth/drive.file";
let expires,
  validUntil = 0,
  remember = false,
  session = "",
  saving = Promise.resolve();
const validTG = (s) =>
  /^[1-9][0-9]{0,9}$/.test(s.apiId) &&
  Number(s.apiId) <= 2147483647 &&
  /^[0-9a-f]{32}$/i.test(s.apiHash);
const validGoogle = (id) =>
  /^[0-9]+[-a-z0-9]*[.]apps[.]googleusercontent[.]com$/i.test(id);
const configured = () => validTG(settings) && validGoogle(settings.clientId);
function persist() {
  if (!remember) return Promise.resolve();
  const data = { settings: { ...settings }, session, token, validUntil };
  saving = saving
    .then(() => saveProfile(data))
    .catch(() =>
      notify("Could not save in this browser. Keep this tab open.", true),
    );
  return saving;
}
function availability() {
  $("settings").textContent = configured() ? "Settings" : "Setup";
  $("tgUser").textContent =
    user?.firstName || (user ? "Connected" : "Scan a QR code to connect");
  $("gUser").textContent = token ? "Connected" : "Sign in with Google";
  $("tg").textContent = user ? "Connected" : "Connect";
  $("google").textContent = token ? "Reconnect" : "Connect";
  $("start").firstChild.textContent = configured()
    ? "Start backup "
    : "Set up DriveUp ";
  if (configured()) ready();
  else
    notify(
      "Set up your accounts once. Choose Remember this browser to reuse your sign-ins.",
    );
}
function useToken(value, until) {
  clearTimeout(expires);
  token = value;
  validUntil = until;
  expires = setTimeout(
    () => {
      token = undefined;
      validUntil = 0;
      persist();
      $("gUser").textContent = "Sign-in expired";
      notify("Reconnect Google to resume your backup.", true);
    },
    Math.max(0, until - Date.now()),
  );
}
let client,
  user,
  token,
  run,
  paused = false;
const modal = $("modal");
function notify(message, error = false) {
  $("status").textContent = message;
  $("activity").classList.toggle("error", error);
}
function show(title, text) {
  $("title").textContent = title;
  $("content").textContent = text;
  modal.showModal();
}
function config() {
  if (user || token || session) {
    show(
      "Account settings",
      remember
        ? "This browser remembers your encrypted setup. Use Disconnect & clear data to remove it or change accounts."
        : "Your account settings last for this tab. Use Disconnect & clear data to change accounts.",
    );
    return;
  }
  show("Set up DriveUp", "");
  $("content").append($("config").content.cloneNode(true));
  modal.addEventListener(
    "close",
    () => {
      if (!modal.open) $("content").replaceChildren();
    },
    { once: true },
  );
  for (const k in settings) $(k).value = settings[k];
  $("remember").checked = remember;
  $("origin").textContent = location.origin;
  $("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.origin);
      $("copy").textContent = "Copied";
    } catch {
      $("problem").textContent = "Select and copy the origin above.";
    }
  };
  const step = (second) => {
    $("step1").hidden = second;
    $("step2").hidden = !second;
    $("problem").textContent = "";
    modal.scrollTop = 0;
  };
  $("manual").hidden = validGoogle(PUBLISHER.clientId);
  $("provided").hidden = !$("manual").hidden;
  $("next").onclick = () => {
    if (
      !validTG({
        apiId: $("apiId").value.trim(),
        apiHash: $("apiHash").value.trim(),
      })
    ) {
      $("problem").textContent =
        "Check the numeric API ID and 32-character hexadecimal API hash.";
      return;
    }
    step(true);
  };
  $("back").onclick = () => step(false);
  $("save").onclick = async () => {
    if (!validGoogle($("clientId").value.trim())) {
      $("problem").textContent =
        "Enter a Google web client ID ending in .apps.googleusercontent.com.";
      return;
    }
    for (const k in settings) settings[k] = $(k).value.trim();
    remember = $("remember").checked;
    modal.close();
    availability();
    if (remember) await persist();
    else
      await erase().catch(() =>
        notify("Browser storage unavailable. Settings are temporary.", true),
      );
  };
}
$("settings").onclick = config;
$("privacy").onclick = () =>
  show(
    "What stays on this device",
    "Your browser connects to Telegram and Google directly. Google access is limited to files created with or explicitly shared with DriveUp. Telegram sign-in authorizes a full Telegram session. With Remember this browser, settings and sessions are encrypted with a key stored in this browser. This cannot protect against malicious scripts or someone using your browser profile. Otherwise sign-in data stays in this tab. IndexedDB holds sensitive upload URLs, file IDs, and checksum state. Disconnect to clear saved progress. Closing a tab does not revoke an authorized session. You can revoke access in Telegram Devices and your Google Account.",
  );
for (const name of [
  "Videos",
  "Photos",
  "Documents",
  "Audio",
  "Messages",
  "Links",
]) {
  const label = document.createElement("label"),
    box = document.createElement("input");
  label.className = "check";
  box.type = "checkbox";
  box.value = name;
  box.checked = true;
  label.append(box, name);
  $("filters").append(label);
}
function action(id, fn) {
  $(id).onclick = async () => {
    $(id).disabled = true;
    try {
      await fn();
    } catch (e) {
      notify(
        e.name === "AbortError"
          ? "Stopped. Start again to resume."
          : e.message || "Connection failed. Try again.",
        true,
      );
    } finally {
      $(id).disabled = false;
    }
  };
}
function ready() {
  notify(
    user && token
      ? "Accounts connected. Paste the channel link to begin."
      : !user && !token
        ? "Connect Telegram and Google Drive to finish setup."
        : "Connect the other account to continue.",
  );
}
action("tg", async () => {
  if (user) {
    show(
      "Telegram connected",
      "Disconnect and clear data to use another Telegram account.",
    );
    return;
  }
  if (!configured()) return config();
  const credentials = {
    apiId: Number(settings.apiId),
    apiHash: settings.apiHash,
  };
  const auth = new AbortController();
  show(
    "Connect Telegram",
    "Open Telegram on your phone. Go to Settings → Devices → Link Desktop Device. Only scan this code on a site you trust.",
  );
  const canvas = document.createElement("canvas");
  $("content").append(canvas);
  const cancel = () => auth.abort();
  modal.addEventListener("close", cancel, { once: true });
  try {
    client = new TelegramClient(
      new sessions.StringSession(),
      credentials.apiId,
      credentials.apiHash,
      { connectionRetries: 3, deviceModel: "DriveUp Web" },
    );
    await client.connect();
    auth.signal.throwIfAborted();
    user = await client.signInUserWithQrCode(credentials, {
      abortSignal: auth.signal,
      qrCode: async ({ token }) => {
        const str = btoa(String.fromCharCode(...token))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
        await QR.toCanvas(canvas, "tg://login?token=" + str, { width: 230 });
      },
      password: () =>
        new Promise((resolve, reject) => {
          $("content").innerHTML =
            '<form><label>Telegram two-step verification password<input type="password" required autocomplete="off"></label><button>Continue</button></form>';
          const form = $("content").firstElementChild;
          form.onsubmit = (e) => {
            e.preventDefault();
            resolve(form.elements[0].value);
            form.reset();
          };
          auth.signal.addEventListener(
            "abort",
            () => reject(auth.signal.reason),
            { once: true },
          );
        }),
      onError: async (e) => {
        throw e;
      },
    });
    session = client.session.save();
    await persist();
    $("tgUser").textContent = user.firstName || "Connected";
    $("tg").textContent = "Connected";
    ready();
  } finally {
    modal.removeEventListener("close", cancel);
    modal.close();
    $("content").replaceChildren();
    if (!user) await client?.disconnect();
  }
});
let gis;
function loadGoogle() {
  return (gis ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.onload = resolve;
    script.onerror = () => {
      gis = null;
      reject(Error("Google sign-in could not load. Check your connection."));
    };
    document.head.append(script);
  }));
}
action("google", async () => {
  if (!configured()) return config();
  show(
    "Connect Google Drive",
    "DriveUp requests access to files it creates or that you authorize. It can create a DriveUp folder in My Drive for your backup.",
  );
  const button = document.createElement("button");
  button.id = "approve";
  button.textContent = "Loading Google sign-in…";
  button.disabled = true;
  $("content").append(button);
  await loadGoogle();
  button.disabled = false;
  button.textContent = "Continue with Google";
  button.onclick = () => {
    modal.close();
    const oauth = window.google.accounts.oauth2.initTokenClient({
      client_id: settings.clientId,
      scope: driveScope,
      include_granted_scopes: false,
      callback: async (res) => {
        if (
          !res.access_token ||
          !window.google.accounts.oauth2.hasGrantedAllScopes(res, driveScope) ||
          !Number(res.expires_in)
        )
          return notify("Google permission was not granted.", true);
        useToken(
          res.access_token,
          Date.now() + Math.max(0, Number(res.expires_in) - 30) * 1000,
        );
        await persist();
        $("google").textContent = "Reconnect";
        $("gUser").textContent = "Connected";
        ready();
      },
      error_callback: () =>
        notify("Google sign-in closed. Allow popups and try again.", true),
    });
    oauth.requestAccessToken();
  };
});
const rows = new Map();
function update(job, pos, total) {
  if (pos == null) {
    rows.get(job)?.remove();
    rows.delete(job);
    return;
  }
  let row = rows.get(job);
  if (!row) {
    row = document.createElement("div");
    job.started = performance.now();
    job.initial = pos;
    rows.set(job, row);
    $("progress").append(row);
  }
  const bar = document.createElement("progress");
  bar.value = pos;
  bar.max = total;
  const rate =
    (pos - job.initial) /
    1048576 /
    Math.max(0.01, (performance.now() - job.started) / 1000);
  row.textContent =
    job.name +
    " · " +
    Math.floor((pos / total) * 100) +
    "% of " +
    (total / 1048576).toFixed(1) +
    " MiB" +
    (rate ? " · " + rate.toFixed(1) + " MiB/s" : "");
  row.append(bar);
}
function busy(value) {
  for (const el of document.querySelectorAll(
    "main input,main select,#tg,#google,#settings,#clear",
  ))
    el.disabled = value;
  $("controls").hidden = !value;
  $("start").hidden = value;
}
action("start", async () => {
  if (!configured()) return config();
  if (!user) return $("tg").click();
  if (!token || Date.now() >= validUntil) return $("google").click();
  if (!$("channel").value) throw Error("Paste a channel link.");
  const ref = source($("channel").value),
    folder = $("folder").value.trim()
      ? destination($("folder").value)
      : { id: "", key: "" };
  const filters = new Set(
    [...document.querySelectorAll("#filters input:checked")].map(
      (x) => x.value,
    ),
  );
  if (!filters.size) throw Error("Select at least one file or message type.");
  if (!user || !token) throw Error("Connect Telegram and Google Drive first.");
  const from = $("from").valueAsNumber / 1000 || 0,
    until = $("until").valueAsNumber / 1000 + 86400 || Infinity;
  if (until <= from) throw Error("Check the date range.");
  if (!navigator.locks)
    throw Error("Open DriveUp on HTTPS or localhost in a modern browser.");
  await navigator.locks.request(
    "driveup-backup",
    { ifAvailable: true },
    async (lock) => {
      if (!lock) throw Error("Another tab is running a backup.");
      busy(true);
      paused = false;
      $("pause").textContent = "Pause";
      run = new AbortController();
      const { signal } = run;
      const control = async () => {
        while (paused && !signal.aborted) await delay(200);
        signal.throwIfAborted();
      };
      try {
        notify("Checking channel and Drive permissions…");
        const drive = new Drive(token, folder, signal);
        const channel = await channelFor(client, ref);
        if (!folder.id) {
          if (!confirm("Use or create the DriveUp folder in My Drive?"))
            return notify("Backup cancelled.");
          folder.id = (await drive.home()).id;
        }
        const target = await drive.file(folder.id);
        if (
          target?.mimeType !== folderType ||
          target.trashed ||
          !target.capabilities?.canAddChildren
        )
          throw Error(
            "DriveUp cannot write here. Leave the folder blank to use My Drive / DriveUp.",
          );
        await control();
        if (
          !confirm(
            "Back up " +
              channel.title +
              " to " +
              target.name +
              "? Only export content you have permission to save.",
          )
        )
          return notify("Backup cancelled.");
        notify("Reading channel history…");
        await backup({
          client,
          channel,
          drive,
          filters,
          from,
          until,
          workers: Number($("workers").value),
          watch: $("watch").checked,
          notify,
          control,
          update,
        });
      } finally {
        busy(false);
        run = null;
      }
    },
  );
});
$("pause").onclick = () => {
  paused = !paused;
  $("pause").textContent = paused ? "Resume" : "Pause";
  notify(paused ? "Pausing at the next chunk…" : "Resuming…");
};
$("stop").onclick = () => {
  run?.abort();
  notify("Stopping…");
};
action("clear", async () => {
  if (
    !confirm(
      "End this session and delete saved credentials, sessions and upload progress from this browser? Drive files will stay in place.",
    )
  )
    return;
  remember = false;
  clearTimeout(expires);
  await saving;
  await Promise.all([forget(), erase()]);
  changes.postMessage("cleared");
  if (token)
    await loadGoogle().catch(() =>
      alert("Revoke DriveUp manually in Google Account permissions."),
    );
  if (token && window.google?.accounts) {
    const revoked = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      window.google.accounts.oauth2.revoke(token, (r) => {
        clearTimeout(timer);
        resolve(r.success);
      });
    });
    if (!revoked)
      alert(
        "Check DriveUp access in your Google Account. Revocation could not be verified.",
      );
  }
  if (user)
    await client
      .invoke(new Api.auth.LogOut({}))
      .catch(() => alert("Sign out manually in Telegram Settings → Devices."));
  location.reload();
});

async function restore() {
  for (const id of ["tg", "google", "settings", "start", "clear"])
    $(id).disabled = true;
  let warning = "";
  try {
    const saved = await loadProfile();
    if (!saved) return;
    if (!validTG(saved.settings) || !validGoogle(saved.settings.clientId))
      throw Error();
    Object.assign(settings, saved.settings);
    remember = true;
    if (saved.token && saved.validUntil > Date.now())
      useToken(saved.token, saved.validUntil);
    session = saved.session || "";
    if (session) {
      notify("Restoring Telegram…");
      try {
        client = new TelegramClient(
          new sessions.StringSession(session),
          Number(settings.apiId),
          settings.apiHash,
          { connectionRetries: 2, deviceModel: "DriveUp Web" },
        );
        await client.connect();
        if (await client.checkAuthorization()) user = await client.getMe();
        if (!user) throw Error();
      } catch {
        await client?.disconnect().catch(() => {});
        warning = "Reconnect Telegram by scanning a fresh QR code.";
      }
    }
  } catch {
    warning = "Saved setup could not be loaded. Use Setup to continue.";
  } finally {
    for (const id of ["tg", "google", "settings", "start", "clear"])
      $(id).disabled = false;
    availability();
    if (warning) notify(warning, true);
  }
}
restore();
