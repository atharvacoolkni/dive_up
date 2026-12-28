import { Api, utils } from "teleproto";
import { transfer, delay } from "./engine.mjs";
import { createStore, get, set, clear } from "idb-keyval";
const db = createStore("driveup-v1", "transfers");
const store = {
  get: (key) => get(key, db),
  set: (key, value) => set(key, value, db),
};
export const forget = () => clear(db);
export async function channelFor(client, ref) {
  let entity;
  if (ref.invite) {
    const match = await client.invoke(
      new Api.messages.CheckChatInvite({ hash: ref.invite }),
    );
    if (match instanceof Api.ChatInviteAlready) entity = match.chat;
  } else if (ref.privateId) {
    for await (const dialog of client.iterDialogs({})) {
      if (
        dialog.entity instanceof Api.Channel &&
        String(dialog.entity.id) === ref.privateId
      ) {
        entity = dialog.entity;
        break;
      }
    }
  } else entity = await client.getEntity("@" + ref.username);
  if (!(entity instanceof Api.Channel))
    throw Error(
      "Open this channel in Telegram and confirm your account has access.",
    );
  if (entity.noforwards) throw Error("This channel restricts saving content.");
  return entity;
}
const encode = (s) => new TextEncoder().encode(s);
async function digest(text) {
  const bytes = await crypto.subtle.digest("SHA-256", encode(text));
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
const clean = (s) => s.replace(/[\\/\x00-\x1f\x7f]/g, "_").slice(0, 140);
export async function backup({
  client,
  channel,
  drive,
  filters,
  from,
  until,
  workers,
  control,
  notify,
  update,
  watch,
}) {
  const { signal } = drive;
  const prefix = clean(channel.title) + " - ";
  const active = new Set();
  let failed,
    scanned = 0,
    verified = 0,
    skipped = 0,
    protectedCount = 0,
    cursor = 0;
  const summary = () =>
    scanned +
    " scanned · " +
    verified +
    " verified · " +
    skipped +
    " existing · " +
    protectedCount +
    " protected";
  async function queue(job) {
    while (active.size >= workers) await Promise.race(active);
    await control();
    if (failed) throw failed;
    job.id = await digest(
      [drive.folder.id, channel.id.toString(), job.key].join("/"),
    );
    job.name = prefix + job.name;
    const task = transfer(job, drive, store, control, (pos, total) =>
      update(job, pos, total),
    )
      .then((result) => {
        if (result === "skipped") skipped++;
        else verified++;
        notify(summary());
      })
      .catch((e) => {
        failed ??= e;
      })
      .finally(() => {
        active.delete(task);
        update(job, null);
      });
    active.add(task);
  }
  try {
    do {
      if (cursor) {
        const current = await client.getEntity(channel);
        if (
          !(current instanceof Api.Channel) ||
          current.noforwards ||
          String(current.id) !== String(channel.id)
        )
          throw Error("Channel access changed. Check Telegram permissions.");
        channel = current;
      }
      let records = [],
        bucket = -1;
      async function flush() {
        if (!records.length) return;
        const text = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
        const data = encode(text),
          hash = await digest(text);
        const range = records[0].id + "-" + records.at(-1).id;
        await queue({
          name: "messages-" + range + "-" + hash.slice(0, 8) + ".jsonl",
          key: "text/" + hash,
          size: data.length,
          mime: "application/octet-stream",
          open: async function* (offset) {
            yield data.subarray(offset);
          },
        });
        records = [];
      }
      for await (const m of client.iterMessages(channel, {
        reverse: true,
        minId: cursor,
        limit: undefined,
      })) {
        await control();
        if (failed) throw failed;
        cursor = Math.max(cursor, m.id);
        if (m.date < from) continue;
        if (m.date >= until) break;
        scanned++;
        if (scanned % 100 === 0) notify(summary());
        if (m.noforwards || m.media?.ttlSeconds || m.ttlPeriod) {
          protectedCount++;
          continue;
        }
        const media =
          m.media instanceof Api.MessageMediaDocument
            ? m.media.document
            : m.media instanceof Api.MessageMediaPhoto
              ? m.media.photo
              : null;
        if (filters.has("Messages") || filters.has("Links")) {
          const text = m.message || "";
          const links = [
            ...new Set(
              [
                ...(text.match(/(?:https?:\/\/|www\.|t\.me\/)\S+/gi) || []),
                ...(m.entities || []).map((e) => e.url).filter(Boolean),
                m.media?.webpage?.url,
              ].filter(Boolean),
            ),
          ];
          if (filters.has("Messages") || links.length) {
            if (Math.floor(m.id / 500) !== bucket) await flush();
            bucket = Math.floor(m.id / 500);
            records.push({
              id: m.id,
              date: new Date(m.date * 1000).toISOString(),
              sender: m.senderId?.toString(),
              replyTo: m.replyTo?.replyToMsgId,
              text: filters.has("Messages") ? text : undefined,
              links: filters.has("Links") ? links : undefined,
            });
          }
        }
        if (!(media instanceof Api.Photo || media instanceof Api.Document))
          continue;
        const photo = media instanceof Api.Photo;
        const mime = photo
          ? "image/jpeg"
          : media.mimeType || "application/octet-stream";
        const type =
          photo || mime.startsWith("image/")
            ? "Photos"
            : mime.startsWith("video/")
              ? "Videos"
              : mime.startsWith("audio/")
                ? "Audio"
                : "Documents";
        if (!filters.has(type)) continue;
        const size = Number(utils.getFileInfo(m).size);
        const filename =
          media.attributes?.find((x) => x.fileName)?.fileName ||
          type.toLowerCase() +
            "-" +
            m.id +
            (photo ? ".jpg" : m.file?.ext || "");
        await queue({
          name: String(m.id).padStart(10, "0") + " - " + clean(filename),
          key: m.id + "/" + media.id,
          size,
          mime: "application/octet-stream",
          open: async function* (offset) {
            let retries = 0,
              current = m;
            while (offset < size) {
              try {
                for await (const part of client.iterDownload(current, {
                  offset,
                  signal,
                })) {
                  await control();
                  offset += part.length;
                  yield part;
                }
                if (offset < size) throw Error("Incomplete download");
              } catch (e) {
                if (signal.aborted || ++retries > 3 || e.seconds) throw e;
                await delay(1000 * 2 ** retries);
                await control();
                [current] = await client.getMessages(channel, { ids: [m.id] });
                if (
                  !current ||
                  current.noforwards ||
                  current.media?.ttlSeconds ||
                  String(
                    current.media?.document?.id ?? current.media?.photo?.id,
                  ) !== String(media.id)
                )
                  throw Error("The source changed. Start again to refresh.");
              }
            }
          },
        });
      }
      await flush();
      await Promise.all(active);
      if (failed) throw failed;
      notify(
        summary() + (watch ? " · Watching for new messages" : " · Finished"),
      );
      if (watch)
        for (let i = 0; i < 300; i++) {
          await control();
          await delay(1000);
        }
    } while (watch);
  } finally {
    await Promise.all(active);
  }
}
