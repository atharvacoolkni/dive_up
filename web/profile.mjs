import { createStore, get, update, del } from "idb-keyval";
const db = createStore("driveup-account-v1", "account");
const record = "profile";
let generation;
export const erase = () => del(record, db);
export async function saveProfile(data) {
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    bytes,
  );
  const next = crypto.randomUUID();
  await update(
    record,
    (current) => {
      if (current?.generation !== generation)
        throw Error("Profile changed in another tab.");
      return { key, iv, ciphertext, generation: next };
    },
    db,
  );
  generation = next;
}
export async function loadProfile() {
  const saved = await get(record, db);
  if (!saved) return null;
  const { key, iv, ciphertext } = saved;
  const bytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext,
  );
  generation = saved.generation;
  return JSON.parse(new TextDecoder().decode(bytes));
}
