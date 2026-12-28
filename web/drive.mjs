import { retry } from "./engine.mjs";
const base = "https://www.googleapis.com/drive/v3/files";
const fields = "id,size,md5Checksum,trashed,name,parents";
export const folderType = "application/vnd.google-apps.folder";
export class Drive {
  constructor(token, folder, signal) {
    this.token = token;
    this.folder = folder;
    this.signal = signal;
  }
  async request(url, options = {}) {
    if (new URL(url).origin !== "https://www.googleapis.com")
      throw Error("Invalid Google upload URL.");
    const headers = {
      Authorization: "Bearer " + this.token,
      ...options.headers,
    };
    if (this.folder.key)
      headers["X-Goog-Drive-Resource-Keys"] =
        this.folder.id + "/" + this.folder.key;
    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers,
        redirect: "error",
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(120000)]),
      });
    } catch (e) {
      if (this.signal.aborted) throw e;
      throw Object.assign(
        Error("Network interrupted. Check your connection and resume."),
        { transient: true },
      );
    }
    if (response.ok || response.status === 308 || response.status === 404)
      return response;
    const error = (await response.json().catch(() => ({}))).error;
    const reason = error?.errors?.[0]?.reason;
    const transient =
      [408, 429, 500, 502, 503, 504].includes(response.status) ||
      ["rateLimitExceeded", "userRateLimitExceeded"].includes(reason);
    throw Object.assign(
      Error(
        response.status === 401
          ? "Google sign-in expired. Reconnect Google and resume."
          : "Google Drive: " + (error?.message || response.status),
      ),
      { transient, after: Number(response.headers.get("Retry-After")) * 1000 },
    );
  }
  async file(id) {
    const response = await retry(() =>
      this.request(
        base +
          "/" +
          id +
          "?supportsAllDrives=true&fields=" +
          fields +
          ",mimeType,capabilities(canAddChildren)",
      ),
    );
    return response.status === 404 ? null : response.json();
  }
  async find(id) {
    const q =
      "'" +
      this.folder.id +
      "' in parents and trashed=false and appProperties has { key='driveUp' and value='" +
      id +
      "' }";
    const response = await retry(() =>
      this.request(
        base +
          "?" +
          new URLSearchParams({
            q,
            fields: "files(" + fields + ")",
            supportsAllDrives: "true",
            includeItemsFromAllDrives: "true",
          }),
      ),
    );
    if (!response.ok) throw Error("Cannot search the selected folder.");
    return (await response.json()).files[0];
  }
  async start({ id, name, size, mime }) {
    const r = await retry(() =>
      this.request(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=" +
          fields,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Upload-Content-Type": mime,
            "X-Upload-Content-Length": String(size),
          },
          body: JSON.stringify({
            name,
            mimeType: mime,
            parents: [this.folder.id],
            appProperties: { driveUp: id },
          }),
        },
      ),
    );
    const url = r.headers.get("Location");
    if (!url) throw Error("Google did not return an upload session.");
    return url;
  }
  async put(url, body, pos, size) {
    const range = body
      ? "bytes " + pos + "-" + (pos + body.length - 1) + "/" + size
      : "bytes */" + size;
    const r = await this.request(url, {
      method: "PUT",
      body,
      headers: { "Content-Range": range },
    });
    if (r.status === 404) return { expired: true };
    if (r.status === 308) {
      const match = /^bytes=0-(\d+)$/.exec(r.headers.get("Range") || "");
      return { offset: match ? Number(match[1]) + 1 : 0 };
    }
    return { file: await r.json() };
  }
  probe(url, size) {
    return retry(() => this.put(url, null, 0, size));
  }
}
