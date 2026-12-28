import Spark from "spark-md5";
export const chunk = 4 * 1024 * 1024;
export function destination(value) {
  const u = new URL(value);
  if (u.origin !== "https://drive.google.com")
    throw Error("Use a Google Drive folder link.");
  const id =
    u.pathname.match(/\/folders\/([\w-]+)\/?$/)?.[1] ||
    (u.pathname === "/open" && u.searchParams.get("id"));
  const key = u.searchParams.get("resourcekey") || "";
  if (!id || !/^[-\w]+$/.test(id) || !/^[\w-]*$/.test(key))
    throw Error("Paste a folder link, not a file link.");
  return { id, key };
}
export function source(value) {
  const u = new URL(value.trim().replace(/^(?!https:\/\/)/, "https://"));
  if (
    !["t.me", "telegram.me", "www.t.me"].includes(u.hostname) ||
    u.protocol !== "https:"
  )
    throw Error("Use a t.me channel link.");
  const path = u.pathname.replace(/^\/s\//, "/").replace(/\/$/, "");
  const invite = path.match(/^\/(?:\+|joinchat\/)([\w-]+)$/);
  if (invite) return { invite: invite[1] };
  const privateId = path.match(/^\/c\/(\d+)(?:\/\d+)*$/);
  if (privateId) return { privateId: privateId[1] };
  const username = path.match(/^\/([a-zA-Z][\w]{3,})(?:\/\d+)*$/);
  if (!username) throw Error("Invalid channel link.");
  return { username: username[1] };
}
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
export async function retry(fn, wait = delay) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!e.transient || i >= 5) throw e;
      await wait(Math.max(e.after || 0, 1000 * 2 ** i + Math.random() * 500));
    }
  }
}
export function verify(file, size, hash) {
  if (Number(file.size) !== size || file.md5Checksum !== hash)
    throw Error(
      "Drive verification failed. Inspect the destination before retrying.",
    );
}
export async function transfer(job, api, store, control, report) {
  const { id, size, open } = job;
  await control();
  if (!Number.isSafeInteger(size) || size <= 0)
    throw Error("Missing or empty media size.");
  let state = await store.get(id);
  if (state?.done) {
    const file = await api.file(state.done);
    if (
      file &&
      !file.trashed &&
      (!file.parents || file.parents.includes(api.folder.id))
    ) {
      verify(file, size, state.hash);
      return "skipped";
    }
    state = null;
  }

  const old = await api.find(id);
  if (old) {
    if (!state?.finalHash) {
      const hash = new Spark.ArrayBuffer();
      for await (const piece of open(0)) {
        await control();
        hash.append(new Uint8Array(piece).buffer);
      }
      verify(old, size, hash.end());
    } else verify(old, size, state.finalHash);
    await store.set(id, { done: old.id, hash: old.md5Checksum });
    return "skipped";
  }
  if (state && state.size !== size) state = null;
  let pos = 0,
    md5 = new Spark.ArrayBuffer();
  async function finish(file, hash) {
    verify(file, size, hash);
    await store.set(id, { done: file.id, hash });
    report(size, size);
    return "verified";
  }
  if (state) {
    const result = await api.probe(state.url, size);
    if (result.file) return finish(result.file, state.finalHash);
    if (result.expired) state = null;
    else {
      pos = result.offset;
      if (pos >= size)
        throw Error("Drive has not confirmed the final chunk. Retry later.");
      if (pos === state.pos) md5.setState(structuredClone(state.hash));
      else if (pos === state.next && state.nextHash)
        md5.setState(structuredClone(state.nextHash));
      else state = null;
    }
  }
  if (!state) {
    pos = 0;
    state = { url: await api.start(job), pos, size, hash: md5.getState() };
    await store.set(id, state);
  }
  report(pos, size);
  let buf = new Uint8Array(Math.min(chunk, size - pos)),
    used = 0;
  for await (const piece of open(pos)) {
    await control();
    if (piece.length + pos + used > size)
      throw Error("Telegram returned more data than expected.");
    let index = 0;
    while (index < piece.length) {
      const count = Math.min(piece.length - index, buf.length - used);
      buf.set(piece.subarray(index, index + count), used);
      used += count;
      index += count;
      if (used !== buf.length) continue;
      const end = pos + used;
      md5.append(buf.buffer);
      const nextHash = md5.getState();
      const finalHash = end === size ? md5.end() : undefined;
      await store.set(id, { ...state, pos, next: end, nextHash, finalHash });
      let sent = pos,
        uncertain = false;
      const response = await retry(async () => {
        await control();
        if (uncertain) {
          const status = await api.probe(state.url, size);
          if (status.expired)
            throw Error("Upload session expired. Restart the transfer.");
          if (status.file || status.offset === end) return status;
          if (status.offset < pos || status.offset > end)
            throw Error("Unexpected Drive offset.");
          sent = status.offset;
        }
        uncertain = true;
        const result = await api.put(
          state.url,
          buf.subarray(sent - pos),
          sent,
          size,
        );
        if (result.expired)
          throw Error("Session expired. Start again to get a new upload URL.");
        if (!result.file && result.offset !== end)
          throw Object.assign(Error("Incomplete chunk"), { transient: true });
        return result;
      });
      if (response.file) return finish(response.file, finalHash);
      if (end === size)
        throw Error(
          "Drive has not confirmed completion. Resume to check again.",
        );
      pos = end;
      used = 0;
      state = { url: state.url, pos, size, hash: nextHash };
      await store.set(id, state);
      report(pos, size);
      buf = new Uint8Array(Math.min(chunk, size - pos));
    }
  }
  throw Error("Telegram download ended early. Retry to resume.");
}
