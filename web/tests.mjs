import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { source, destination, transfer, chunk, retry } from "./engine.mjs";
import { Drive } from "./drive.mjs";
import { channelFor } from "./backup.mjs";
import { Api } from "teleproto";
const checksum = (data) => createHash("md5").update(data).digest("hex");
function fixture(size = chunk + 13) {
  const data = Buffer.alloc(size, 37);
  let state;
  const store = {
    get: () => structuredClone(state),
    set: (_, s) => {
      state = structuredClone(s);
    },
  };
  const offsets = [];
  const job = {
    id: "entry",
    size,
    open: async function* (offset) {
      offsets.push(offset);
      for (let i = offset; i < size; i += 524288)
        yield data.subarray(i, i + 524288);
    },
  };
  const file = { id: "file", size, md5Checksum: checksum(data) };
  const api = {
    find: () => null,
    start: () => "url",
    file: () => file,
    put: async (_, bytes, pos) => {
      assert.deepEqual(
        Buffer.from(bytes),
        data.subarray(pos, pos + bytes.length),
      );
      return pos + bytes.length === size
        ? { file }
        : { offset: pos + bytes.length };
    },
  };
  return {
    file,
    offsets,
    api,
    store,
    run: () =>
      transfer(
        job,
        api,
        store,
        () => {},
        () => {},
      ),
  };
}
test("channel formats", () => {
  assert.equal(source("t.me/c/132/43").privateId, "132");
  assert.equal(source("https://t.me/+Test").invite, "Test");
  assert.equal(source("https://t.me/s/hello/23").username, "hello");
  assert.throws(() => source("https://t.me.example.org/bad"));
});
test("Drive host and resource key", () => {
  assert.deepEqual(
    destination("https://drive.google.com/drive/u/0/folders/abc?resourcekey=x"),
    { id: "abc", key: "x" },
  );
  assert.throws(() => destination("https://evil.org/folders/abc"));
});
test("restricted channel rejected", async () => {
  await assert.rejects(
    channelFor(
      { getEntity: async () => new Api.Channel({ noforwards: true }) },
      { username: "demo" },
    ),
    /restricts/,
  );
});
test("verified transfers skip second download", async () => {
  const f = fixture();
  assert.equal(await f.run(), "verified");
  assert.equal(await f.run(), "skipped");
  assert.deepEqual(f.offsets, [0]);
});
test("retry from last Drive-confirmed chunk", async () => {
  const f = fixture(),
    put = f.api.put;
  f.api.put = async (...args) => {
    if (args[2]) throw Error("offline");
    return put(...args);
  };
  await assert.rejects(f.run(), /offline/);
  f.api.probe = () => ({ offset: chunk });
  f.api.put = put;
  await f.run();
  assert.deepEqual(f.offsets, [0, chunk]);
});
test("lost first response recovers pending hash", async () => {
  const f = fixture(),
    put = f.api.put;
  f.api.put = () => {
    throw Error("lost");
  };
  await assert.rejects(f.run());
  f.api.probe = () => ({ offset: chunk });
  f.api.put = put;
  await f.run();
  assert.deepEqual(f.offsets, [0, chunk]);
});
test("expired upload restarts from zero", async () => {
  const f = fixture(27),
    put = f.api.put;
  f.api.put = () => {
    throw Error("offline");
  };
  await assert.rejects(f.run());
  f.api.probe = () => ({ expired: true });
  f.api.put = put;
  await f.run();
  assert.deepEqual(f.offsets, [0, 0]);
});
test("wrong checksum never marked done", async () => {
  const f = fixture(55);
  f.file.md5Checksum = "wrong";
  await assert.rejects(f.run(), /verification/);
  assert.equal(f.store.get().done, undefined);
});
test("bounded retries and permanent errors", async () => {
  let count = 0;
  await assert.rejects(
    retry(
      () => {
        count++;
        throw Object.assign(Error(), { transient: true });
      },
      () => {},
    ),
  );
  assert.equal(count, 6);
  await assert.rejects(
    retry(() => {
      count++;
      throw Error();
    }),
  );
  assert.equal(count, 7);
});
test("probe parses 308 and missing range", async () => {
  const d = new Drive("", {}, new AbortController().signal);
  d.request = async () =>
    new Response(null, { status: 308, headers: { Range: "bytes=0-123" } });
  assert.equal(
    (
      await d.probe(
        "https://www.googleapis.com/upload/drive/v3/files?upload_id=test",
        444,
      )
    ).offset,
    124,
  );
  d.request = async () => new Response(null, { status: 308 });
  assert.equal(
    (
      await d.probe(
        "https://www.googleapis.com/upload/drive/v3/files?upload_id=test",
        444,
      )
    ).offset,
    0,
  );
});
test("does not send authorization outside Drive", async () => {
  const d = new Drive("", {}, new AbortController().signal);
  await assert.rejects(d.request("https://example.org/"), /Invalid/);
});
test("synthetic channel transfers media and text once and skips protected and disappearing messages", async () => {
  await import("fake-indexeddb/auto");
  const { backup, forget } = await import("./backup.mjs");
  const uploads = new Map();
  const files = new Map();
  const drive = {
    folder: { id: "folder" },
    signal: new AbortController().signal,
    find: () => null,
    file: (id) => files.get(id),
    start: (job) => job.name,
    put: async (name, bytes) => {
      uploads.set(name, Buffer.from(bytes).toString());
      const file = {
        size: bytes.length,
        id: name,
        md5Checksum: checksum(bytes),
      };
      files.set(name, file);
      return { file };
    },
  };
  const client = {
    async *iterMessages() {
      yield new Api.Message({
        id: 1,
        date: 43,
        message: "private",
        noforwards: true,
      });
      yield new Api.Message({
        id: 2,
        date: 44,
        message: "temporary",
        ttlPeriod: 45,
      });
      yield new Api.Message({
        id: 3,
        date: 45,
        message: "public",
        media: new Api.MessageMediaDocument({
          document: new Api.Document({
            id: 7,
            size: 5,
            attributes: [
              new Api.DocumentAttributeFilename({ fileName: "demo.txt" }),
            ],
          }),
        }),
      });
    },
    async *iterDownload() {
      yield Buffer.from("hello");
    },
  };
  const params = {
    channel: { title: "Sample", id: 123 },
    drive,
    client,
    from: 0,
    until: 100,
    filters: new Set(["Messages", "Documents"]),
    workers: 2,
    control: () => {},
    notify: () => {},
    update: () => {},
  };
  await backup(params);
  assert.equal(uploads.size, 2);
  const transcript = [...uploads.values()].find((v) => v.startsWith("{"));
  assert.equal(JSON.parse(transcript).text, "public");
  assert.ok([...uploads.values()].includes("hello"));
  uploads.clear();
  await backup(params);
  assert.equal(uploads.size, 0);
  await forget();
});
test("default destination reuses only the app folder", async () => {
  const drive = new Drive("", {}, new AbortController().signal);
  drive.request = async (url) => {
    const q = new URL(url).searchParams.get("q");
    assert.match(q, /driveUpRoot/);
    assert.match(q, /trashed=false/);
    return Response.json({ files: [{ id: "existing" }] });
  };
  assert.equal((await drive.home()).id, "existing");
});
test("creates one app-marked folder without changing sharing", async () => {
  const drive = new Drive("", {}, new AbortController().signal);
  drive.request = async (url, options) => {
    if (!options) return Response.json({ files: [] });
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), {
      name: "DriveUp",
      mimeType: "application/vnd.google-apps.folder",
      appProperties: { driveUpRoot: "v1" },
    });
    return Response.json({ id: "new" });
  };
  assert.equal((await drive.home()).id, "new");
});
test("invalid checkpoint URLs fail before network access", async () => {
  const drive = new Drive("", {}, new AbortController().signal);
  await assert.rejects(
    drive.probe("https://www.googleapis.com/calendar/v3?upload_id=x", 50),
    /Invalid/,
  );
});
