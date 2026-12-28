import { TelegramClient, Api, sessions } from "teleproto";
import QR from "qrcode";
import { source, destination, delay } from "./engine.mjs";
import { Drive, folderType } from "./drive.mjs";
import { backup, channelFor, forget } from "./backup.mjs";
const $ = (id) => document.getElementById(id);
const settings = { ...PUBLISHER };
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
  show("Application setup", "");
  $("content").append($("config").content.cloneNode(true));
  for (const k in settings) $(k).value = settings[k];
  $("save").onclick = () => {
    for (const k in settings) settings[k] = $(k).value.trim();
    modal.close();
    notify("Settings applied. Connect your accounts.");
  };
}
$("settings").onclick = config;
$("privacy").onclick = () =>
  show(
    "What stays on this device",
    "Your browser connects to Telegram and Google directly. Google sign-in uses full Drive access to write to existing folders. This app only requests the selected destination and its backup files. Telegram sign-in authorizes a full Telegram session. Sign-in tokens stay in memory. IndexedDB holds sensitive upload URLs, file IDs, and checksum state. Disconnect to clear saved progress. Closing a tab does not revoke an authorized session. You can revoke access in Telegram Devices and your Google Account.",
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
      ? "Accounts connected. Paste both links and start your backup."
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
  if (!Number(settings.apiId) || !settings.apiHash) return config();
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
      new sessions.MemorySession(),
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
  if (!settings.clientId) return config();
  show(
    "Connect Google Drive",
    "To use a pasted folder link, DriveUp requests full Google Drive access. Review this permission before continuing.",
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
      scope: "https://www.googleapis.com/auth/drive",
      callback: (res) => {
        if (!res.access_token)
          return notify("Google permission was not granted.", true);
        token = res.access_token;
        $("google").textContent = "Reconnect";
        $("gUser").textContent = "Connected for this tab";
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
  if (!$("channel").value || !$("folder").value)
    throw Error("Paste a channel link and a Google Drive folder link.");
  const ref = source($("channel").value),
    folder = destination($("folder").value);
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
        const [channel, target] = await Promise.all([
          channelFor(client, ref),
          drive.file(folder.id),
        ]);
        if (
          target?.mimeType !== folderType ||
          target.trashed ||
          !target.capabilities?.canAddChildren
        )
          throw Error("Choose a Google Drive folder you can edit.");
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
      "End this Telegram session and forget local upload progress? Drive files will stay in place.",
    )
  )
    return;
  await forget();
  if (token) window.google.accounts.oauth2.revoke(token, () => {});
  if (user)
    await client
      .invoke(new Api.auth.LogOut({}))
      .catch(() => alert("Sign out manually in Telegram Settings → Devices."));
  location.reload();
});
if (!settings.clientId || !settings.apiHash || !settings.apiId)
  notify(
    "Self-hosted setup needed. Open Setup to add your Telegram and Google application details.",
  );
