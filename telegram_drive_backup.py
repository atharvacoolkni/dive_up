#!/usr/bin/env python3
"""Copy Telegram messages and attachments to a user-selected Google Drive folder."""
from __future__ import annotations

import argparse
import asyncio
from contextlib import contextmanager
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
PRIVATE = ROOT / "private"
CACHE = ROOT / "temporary_files"
DISK_MARGIN = 64 * 1024 * 1024


def remote_component(name: str, fallback: str) -> str:
    if not name or name in {".", ".."}:
        return fallback
    return re.sub(r"[/\\\x00-\x1f\x7f]", "_", name).strip(". ")[:200] or fallback


def is_web_preview(message) -> bool:
    from telethon.tl.types import MessageMediaWebPage

    return isinstance(getattr(message, "media", None), MessageMediaWebPage) or getattr(message, "web_preview", None) is not None


def attachment_name(message) -> str | None:
    if is_web_preview(message):
        return None
    document, photo = getattr(message, "document", None), getattr(message, "photo", None)
    if not document and not photo:
        return None
    file = getattr(message, "file", None)
    name = getattr(file, "name", None)
    if name:
        return remote_component(name, f"file_{message.id}")
    mime_type = getattr(document, "mime_type", "") or ""
    video = bool(getattr(message, "video", None)) or mime_type.startswith("video/")
    kind = "photo" if photo else "video" if video else "file"
    extension = getattr(file, "ext", None) or mimetypes.guess_extension(mime_type)
    extension = extension or (".jpg" if photo else ".mp4" if video else ".bin")
    caption = (getattr(message, "message", "") or "").strip()
    stem = caption.splitlines()[0][:100] if caption else f"{kind}_{message.id}"
    stem = remote_component(stem, f"{kind}_{message.id}")
    return stem if stem.lower().endswith(extension.lower()) else stem + extension


def link_attachment(message) -> tuple[str, bytes] | None:
    text = getattr(message, "message", "") or ""
    entities = getattr(message, "entities", None) or []
    has_url = bool(re.search(r"\b(?:https?://|www\.|t\.me/)\S+", text, re.IGNORECASE))
    extra_urls = []
    for entity in entities:
        if type(entity).__name__ == "MessageEntityUrl":
            has_url = True
        url = getattr(entity, "url", None)
        if isinstance(url, str) and url and url not in text and url not in extra_urls:
            extra_urls.append(url)
    preview = getattr(message, "web_preview", None)
    preview_url = getattr(preview, "url", None)
    if isinstance(preview_url, str) and preview_url and preview_url not in text and preview_url not in extra_urls:
        extra_urls.append(preview_url)
    if not has_url and not extra_urls:
        return None

    first_line = text.strip().splitlines()[0] if text.strip() else ""
    first_line = re.sub(r"\b(?:https?://|www\.|t\.me/)\S+", "", first_line, flags=re.IGNORECASE).strip()
    if not first_line:
        first_line = f"Link {message.id}"
    stem = remote_component(first_line[:100], f"Link {message.id}")
    filename = stem if stem.lower().endswith(".txt") else stem + ".txt"
    content = text
    if extra_urls:
        content = content.rstrip() + ("\n\n" if content.strip() else "") + "Links:\n" + "\n".join(extra_urls)
    if not content.endswith("\n"):
        content += "\n"
    return filename, content.encode("utf-8")


def message_folder(message_id: int, filename: str) -> str:
    label = remote_component(filename, "file")[:100]
    return f"{message_id:012d} - {label}"


def drive_join(folder: str, name: str) -> str:
    return folder + name if folder.endswith("/") or (folder.endswith(":") and folder.count(":") == 1) else folder + "/" + name


def parse_drive_link(link: str) -> tuple[str, str | None]:
    parsed = urlparse(link.strip())
    if parsed.scheme not in ("https", "http") or parsed.hostname != "drive.google.com":
        raise ValueError("Paste a Google Drive folder link from drive.google.com.")
    query = parse_qs(parsed.query)
    parts = parsed.path.split("/")
    folder_id = ""
    if "folders" in parts:
        index = parts.index("folders")
        if index + 1 < len(parts):
            folder_id = parts[index + 1]
    elif parsed.path == "/open":
        folder_id = query.get("id", [""])[0]
    if not re.fullmatch(r"[A-Za-z0-9_-]+", folder_id):
        raise ValueError("The link must point to a Google Drive folder.")
    return folder_id, query.get("resourcekey", [None])[0]


def rclone(*args: str, capture: bool = False) -> str:
    command = ["rclone", *args]
    if capture:
        result = subprocess.run(command, check=True, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, encoding="utf-8", errors="replace")
        return result.stdout
    subprocess.run(command, check=True)
    return ""


def drive_remotes() -> list[str]:
    return [line.strip() for line in rclone("listremotes", "--type", "drive", "--exact", capture=True).splitlines()
            if line.strip()]


def choose_remote() -> str:
    if not shutil.which("rclone"):
        raise RuntimeError("rclone is required. See README.md for setup instructions.")
    rclone("version", capture=True)
    names = drive_remotes()
    if not names:
        print("Connect Google Drive once using rclone's interactive setup.")
        rclone("config")
        names = drive_remotes()
    if not names:
        raise RuntimeError("No Google Drive remote was configured.")
    saved_path = PRIVATE / "drive_remote.json"
    if saved_path.exists():
        saved = json.loads(saved_path.read_text(encoding="utf-8"))["remote"]
        if saved in names:
            return saved
    if len(names) == 1:
        selected = names[0]
    else:
        print("Choose the Google Drive account for this app (one-time setup).")
        for index, name in enumerate(names, 1):
            print(f"  {index}. {name}")
        while True:
            answer = input("Google Drive account number: ").strip()
            if answer.isdigit() and 1 <= int(answer) <= len(names):
                selected = names[int(answer) - 1]
                break
    saved_path.write_text(json.dumps({"remote": selected}), encoding="utf-8")
    return selected


class Drive:
    def __init__(self, remote: str, folder_id: str, resource_key: str | None, parallel: int = 1):
        self.remote = remote
        self.parallel = parallel
        self.folder_id = folder_id
        self.flags = ["--drive-root-folder-id", folder_id, "--drive-skip-shortcuts"]
        if resource_key:
            self.flags.extend(["--drive-resource-key", resource_key])
        self.scope = json.dumps([remote, folder_id])

    def run(self, *args: str, capture: bool = False) -> str:
        return rclone(*args, *self.flags, capture=capture)

    def list(self, path: str) -> list[dict]:
        return json.loads(self.run("lsjson", path, capture=True))

    def upload(self, local: Path, path: str) -> None:
        progress = ["--progress", "--stats", "10s", "--stats-one-line"] if self.parallel == 1 else ["--stats", "0"]
        self.run("copyto", str(local), path, "--immutable", "--checksum",
                 "--retries", "5", "--low-level-retries", "10", *progress)
        info = json.loads(self.run("lsjson", path, "--stat", "--hash", capture=True))
        md5 = next((value for key, value in (info.get("Hashes") or {}).items()
                    if key.lower() == "md5" and value), None)
        if not md5 or info.get("IsDir") or info.get("Size") != local.stat().st_size:
            raise RuntimeError("Drive size/checksum verification failed; downloaded file retained.")
        checksum = hashlib.md5()
        with local.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(block)
        expected = checksum.hexdigest()
        if md5.lower() != expected:
            raise RuntimeError("Drive checksum mismatch; downloaded file retained.")


def credentials() -> tuple[int, str]:
    env_path = ROOT / ".env"
    if not env_path.is_file():
        env_path = PRIVATE / "credentials.env"
    if not env_path.is_file():
        from getpass import getpass
        print("Open https://my.telegram.org and select API development tools.")
        number = input("API ID: ").strip()
        secret = getpass("API hash (hidden): ").strip()
        if not re.fullmatch("[1-9][0-9]*", number) or not re.fullmatch("[a-fA-F0-9]{32}", secret):
            raise ValueError("Expected a positive API ID and 32 hexadecimal characters.")
        with env_path.open("x", encoding="utf8") as out:
            print(f"TELEGRAM_API_ID={number}", file=out)
            print(f"TELEGRAM_API_HASH={secret}", file=out)
        return int(number), secret

    values = {}
    for line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        key = key.strip()
        if separator and key in {"TELEGRAM_API_ID", "TELEGRAM_API_HASH"}:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            values[key] = value

    api_id = values.get("TELEGRAM_API_ID", "")
    api_hash = values.get("TELEGRAM_API_HASH", "")
    if not api_id.isdigit() or int(api_id) <= 0:
        raise RuntimeError("Set TELEGRAM_API_ID to your numeric Telegram API ID in .env.")
    if not api_hash:
        raise RuntimeError("Set TELEGRAM_API_HASH to your Telegram API hash in .env.")
    return int(api_id), api_hash


async def resolve_channel(client, source, dialogs):
    from telethon.tl.functions.messages import CheckChatInviteRequest
    from telethon.tl.types import Channel, ChatInviteAlready

    title_matches = [dialog.entity for dialog in dialogs if (dialog.name or "").casefold() == source.casefold()]
    if len(title_matches) == 1:
        return title_matches[0]
    if len(title_matches) > 1:
        raise ValueError("Several channels have this name. Use the channel link instead.")
    normalized = source if "://" in source else "https://" + source
    parsed = urlparse(normalized)
    if parsed.hostname in {"t.me", "telegram.me", "www.t.me", "www.telegram.me"}:
        parts = [part for part in parsed.path.split("/") if part]
        if not parts:
            raise ValueError("Telegram link is incomplete.")
        if parts[0] == "c" and len(parts) >= 2 and parts[1].isdigit():
            entity = next((dialog.entity for dialog in dialogs if dialog.is_channel and str(dialog.entity.id) == parts[1]), None)
            if entity is None:
                raise ValueError("This private channel is not accessible from the signed-in account.")
            return entity
        if parts[0].startswith("+") or parts[0] == "joinchat":
            invitation = parts[0][1:] if parts[0].startswith("+") else (parts[1] if len(parts) > 1 else "")
            result = await client(CheckChatInviteRequest(invitation))
            if not isinstance(result, ChatInviteAlready) or not isinstance(result.chat, Channel):
                raise ValueError("Join the channel using your Telegram account first, then retry.")
            return result.chat
        source = parts[1] if parts[0] == "s" and len(parts) > 1 else parts[0]
    entity = await client.get_entity(source)
    if not isinstance(entity, Channel):
        raise ValueError("The entry does not identify a Telegram channel or supergroup.")
    return entity


async def read_channels(client):
    from types import SimpleNamespace
    from telethon.utils import get_display_name, get_peer_id
    from telethon.tl.types import Channel
    dialogs = [dialog async for dialog in client.iter_dialogs()]
    selected = []
    while True:
        source = input("Chat name or link, ? to list, Enter to finish: ").strip()
        if not source and selected:
            return selected
        if not source or source == "?":
            for index, dialog in enumerate(dialogs, 1):
                print(f"#{index}  {remote_component(dialog.name, 'Chat')}")
            continue
        try:
            if re.fullmatch(r"#[1-9][0-9]*", source):
                entity = dialogs[int(source[1:]) - 1].entity
            else:
                entity = await resolve_channel(client, source, dialogs)
            # Preserve existing channel keys and separate user and group IDs.
            key = entity.id if isinstance(entity, Channel) else -10**15 + get_peer_id(entity)
            if getattr(entity, "noforwards", False):
                print("Saving is restricted for this chat.")
                continue
            if any(c.id == key for c in selected):
                print("Already selected.")
                continue
            title = remote_component(get_display_name(entity), "Chat")
            selected.append(SimpleNamespace(entity=entity, id=key, title=title))
            print("Selected:", title)
        except (ValueError, IndexError) as error:
            print("Unable to select chat:", error)


def open_db() -> sqlite3.Connection:
    db = sqlite3.connect(PRIVATE / "ordered_progress.sqlite3")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS transcripts (
          scope TEXT, channel_id INTEGER, last_id INTEGER,
          PRIMARY KEY(scope, channel_id)
        );
        CREATE TABLE IF NOT EXISTS channels (
          scope TEXT NOT NULL, channel_id INTEGER NOT NULL, folder TEXT NOT NULL,
          PRIMARY KEY(scope, channel_id), UNIQUE(scope, folder)
        );
        CREATE TABLE IF NOT EXISTS files (
          scope TEXT NOT NULL, channel_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
          remote_path TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(scope, channel_id, message_id)
        );
        CREATE TABLE IF NOT EXISTS links (
          scope TEXT NOT NULL, channel_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
          remote_path TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(scope, channel_id, message_id)
        );
    """)
    return db


def channel_path(db, drive, channel, occupied):
    saved = db.execute("SELECT folder FROM channels WHERE scope=? AND channel_id=?",
                       (drive.scope, channel.id)).fetchone()
    if saved:
        return saved[0]
    name = remote_component(channel.title, f"Channel {channel.id}")
    folder = drive_join(drive.remote, name)
    suffix = 1
    while folder in occupied:
        label = f"{name} ({channel.id})" if suffix == 1 else f"{name} ({channel.id}-{suffix})"
        folder = drive_join(drive.remote, label)
        suffix += 1
    with db:
        db.execute("INSERT INTO channels VALUES(?,?,?)", (drive.scope, channel.id, folder))
    occupied.add(folder)
    return folder


def file_path(db, drive, channel, message, folder, filename):
    saved = db.execute("SELECT remote_path, done FROM files WHERE scope=? AND channel_id=? AND message_id=?",
                       (drive.scope, channel.id, message.id)).fetchone()
    if saved:
        return saved
    path = drive_join(drive_join(folder, message_folder(message.id, filename)), filename)
    with db:
        db.execute("INSERT INTO files(scope, channel_id, message_id, remote_path) VALUES(?,?,?,?)",
                   (drive.scope, channel.id, message.id, path))
    return path, 0


def link_path(db, drive, channel, message, folder, filename):
    key = (drive.scope, channel.id, message.id)
    saved = db.execute("SELECT remote_path, done FROM links WHERE scope=? AND channel_id=? AND message_id=?", key).fetchone()
    if saved:
        return saved

    # Existing preview or attachment backups keep their numbered message folder.
    previous = db.execute("SELECT remote_path FROM files WHERE scope=? AND channel_id=? AND message_id=?", key).fetchone()
    if previous:
        parent = previous[0].rsplit("/", 1)[0]
        path = drive_join(parent, filename)
        if path == previous[0]:
            path = drive_join(parent, f"Message {message.id} - links.txt")
    else:
        path = drive_join(drive_join(folder, message_folder(message.id, filename)), filename)
    with db:
        db.execute("INSERT INTO links(scope, channel_id, message_id, remote_path) VALUES(?,?,?,?)", (*key, path))
    return path, 0


def progress_callback(message_id: int | None = None):
    started = time.monotonic()
    last = 0.0
    def display(current, total):
        nonlocal last
        now = time.monotonic()
        if now - last >= 2 or current == total:
            last = now
            percent = 100 * current / total if total else 0
            rate = current / max(now - started, 0.001)
            rate_text = f"{rate / 2**20:.2f} MiB/s" if rate >= 2**20 else f"{rate / 1024:.0f} KiB/s"
            status = f"Downloading {percent:6.1f}% ({current / 2**20:.1f} MiB) at {rate_text}"
            if message_id is None:
                print(f"\r{status}", end="", flush=True)
            else:
                print(f"[Message {message_id}] {status}", flush=True)
    return display


async def backup_one(client, drive, channel, message, folder, filename, db, parallel=False):
    path, done = file_path(db, drive, channel, message, folder, filename)
    local_dir = CACHE / str(channel.id)
    local = local_dir / f"{message.id}.bin"
    partial = local.with_suffix(".part")
    if done:
        local.unlink(missing_ok=True)
        return False
    local_dir.mkdir(parents=True, exist_ok=True)
    expected = getattr(getattr(message, "document", None), "size", None)
    if local.exists() and expected is not None and local.stat().st_size != expected:
        local.unlink()
    if not local.exists():
        partial.unlink(missing_ok=True)
        if expected is not None and shutil.disk_usage(local_dir).free < expected + DISK_MARGIN:
            raise RuntimeError(f"Insufficient disk space for {filename}.")
        print(f"\n[{channel.title} / message {message.id}] {filename}")
        result = await client.download_media(
            message, file=str(partial), progress_callback=progress_callback(message.id if parallel else None)
        )
        if not parallel:
            print()
        if not result or not Path(result).is_file():
            raise RuntimeError("Telegram did not return a downloadable file.")
        actual = Path(result)
        if expected is not None and actual.stat().st_size != expected:
            raise RuntimeError("Telegram download size check failed. Restart to retry.")
        os.replace(actual, local)
    print(f"Uploading {filename} ...")
    await asyncio.to_thread(drive.upload, local, path)
    with db:
        db.execute("UPDATE files SET done=1 WHERE scope=? AND channel_id=? AND message_id=?",
                   (drive.scope, channel.id, message.id))
    local.unlink()
    print(f"Verified: {path}")
    return True


async def backup_link(drive, channel, message, folder, link, db):
    filename, contents = link
    path, done = link_path(db, drive, channel, message, folder, filename)
    local_dir = CACHE / str(channel.id)
    local = local_dir / f"{message.id}.links.txt"
    if not done:
        local_dir.mkdir(parents=True, exist_ok=True)
        local.write_bytes(contents)
        print(f"\n[Message {message.id}] Saving original link: {filename}")
        await asyncio.to_thread(drive.upload, local, path)
        with db:
            db.execute("UPDATE links SET done=1 WHERE scope=? AND channel_id=? AND message_id=?",
                       (drive.scope, channel.id, message.id))
        print(f"Verified link: {path}")
    local.unlink(missing_ok=True)
    if is_web_preview(message):
        # Clean up this app's stale thumbnail cache after the URL is safely backed up.
        (local_dir / f"{message.id}.bin").unlink(missing_ok=True)
        (local_dir / f"{message.id}.part").unlink(missing_ok=True)
    return not done


async def backup_message(client, drive, channel, message, folder, filename, link, db, parallel=False):
    results = []
    if filename is not None:
        results.append(await backup_one(client, drive, channel, message, folder, filename, db, parallel))
    if link is not None:
        results.append(await backup_link(drive, channel, message, folder, link, db))
    uploaded = sum(results)
    return uploaded, len(results) - uploaded


def download_space_needed(channel, message) -> int | None:
    size = getattr(getattr(message, "document", None), "size", None)
    local = CACHE / str(channel.id) / f"{message.id}.bin"
    if local.is_file() and (size is None or local.stat().st_size == size):
        return 0
    return size


async def scan(client, drive, channel, folder, db, min_id=0, parallel=1):
    if getattr(channel, "noforwards", False):
        print(f"Skipped {channel.title}: Telegram restricts saving from this channel.")
        return min_id
    await asyncio.to_thread(drive.run, "mkdir", folder)
    uploaded = previously_done = protected = 0
    last_seen = min_id
    key = (drive.scope, channel.id)
    row = db.execute("SELECT last_id FROM transcripts WHERE scope=? AND channel_id=?", key).fetchone()
    checkpoint = row[0] if row else 0
    records = []

    async def flush():
        if not records:
            return
        data = "".join(records).encode("utf8")
        digest = hashlib.sha256(data).hexdigest()[:16]
        name = f"{last_seen:012d}-{digest}.jsonl"
        CACHE.mkdir(exist_ok=True)
        local = CACHE / name
        local.write_bytes(data)
        await asyncio.to_thread(drive.upload, local, drive_join(folder, "Transcript/" + name))
        with db:
            db.execute("INSERT OR REPLACE INTO transcripts VALUES(?,?,?)", (*key, last_seen))
        local.unlink()
        records.clear()
        print(f"Verified transcript through message {last_seen}.")
    active = {}

    async def collect_completed():
        nonlocal uploaded, previously_done
        finished, _ = await asyncio.wait(active, return_when=asyncio.FIRST_COMPLETED)
        errors = []
        for task in finished:
            del active[task]
            try:
                new_count, done_count = task.result()
                uploaded += new_count
                previously_done += done_count
            except Exception as error:
                errors.append(error)
        if errors:
            raise errors[0]

    print(f"\n=== {channel.title}: oldest message first ({parallel} transfers maximum) ===")
    try:
        async for message in client.iter_messages(channel.entity, min_id=min_id, reverse=True):
            last_seen = max(last_seen, message.id)
            if getattr(message, "noforwards", False):
                protected += 1
                print(f"Skipped protected message {message.id}.")
                continue

            filename = attachment_name(message)
            link = link_attachment(message)
            if message.id > checkpoint:
                records.append(json.dumps({
                    "id": message.id, "date": message.date.isoformat(),
                    "sender_id": message.sender_id, "reply_to": message.reply_to_msg_id,
                    "text": message.message or "", "attachment": filename,
                    "media": type(message.media).__name__ if message.media else None,
                }, ensure_ascii=False) + "\n")
                if len(records) >= 500:
                    await flush()
            if filename is None and link is None:
                continue
            size = download_space_needed(channel, message) if filename is not None else 0
            if size is not None and link is not None:
                size += len(link[1])
            while active:
                reserved = sum(value for value in active.values() if value is not None)
                unknown_size = size is None or any(value is None for value in active.values())
                too_little_space = size is not None and reserved + size + DISK_MARGIN > shutil.disk_usage(ROOT).free
                if len(active) < parallel and not unknown_size and not too_little_space and not any(task.done() for task in active):
                    break
                await collect_completed()

            task = asyncio.create_task(backup_message(
                client, drive, channel, message, folder, filename, link, db, parallel=parallel > 1
            ))
            active[task] = size

        while active:
            await collect_completed()
        await flush()
    except Exception:
        # Finish the other active files so verified progress is recorded before stopping.
        if active:
            await asyncio.gather(*active, return_exceptions=True)
        raise

    print(f"{channel.title}: {uploaded} uploaded, {previously_done} already verified, {protected} protected skipped.")
    return last_seen


async def main(watch: bool, parallel: int = 1):
    from telethon import TelegramClient

    print("\n=== Telegram to Google Drive ===")
    print("Only select chats and files you have permission to save and upload.")
    remote = choose_remote()
    api_id, api_hash = credentials()
    async with TelegramClient(str(PRIVATE / "telegram"), api_id, api_hash) as client:
        channels = await read_channels(client)
        while True:
            link = input("\nGoogle Drive destination folder link: ").strip()
            try:
                folder_id, resource_key = parse_drive_link(link)
                break
            except ValueError as error:
                print(error)
        print("Destination:", remote, folder_id)
        print("Export text, sender IDs, links and attachments from:", ", ".join(c.title for c in channels))
        if input("Start backup? [y/N] ").strip().lower() not in {"y", "yes"}:
            return
        drive = Drive(remote, folder_id, resource_key, parallel)
        root_items = await asyncio.to_thread(drive.list, remote)
        occupied = {drive_join(remote, item["Name"]) for item in root_items}
        with open_db() as db:
            occupied.update(row[0] for row in db.execute("SELECT folder FROM channels WHERE scope=?", (drive.scope,)))
            folders = [channel_path(db, drive, channel, occupied) for channel in channels]
            cursors = [0] * len(channels)
            while True:
                for index, (channel, folder) in enumerate(zip(channels, folders)):
                    cursors[index] = await scan(client, drive, channel, folder, db, cursors[index], parallel)
                print("\nAll selected chats processed. Sort Drive folders by name (A-Z) to see old to new.")
                if not watch:
                    return
                print("Checking for new messages in 5 minutes. Press Ctrl+C to stop.")
                await asyncio.sleep(300)


@contextmanager
def single_instance():
    if os.name == "nt":
        import msvcrt
    else:
        import fcntl

    PRIVATE.mkdir(mode=0o700, exist_ok=True)
    with (PRIVATE / "backup.lock").open("a+b") as lock:
        lock.seek(0)
        if not os.fstat(lock.fileno()).st_size:
            lock.write(b"0")
            lock.flush()
        lock.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError("Another backup process is running.") from error
        yield


if __name__ == "__main__":
    if os.name != "nt":
        os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--watch", action="store_true", help="Check selected channels for new files every 5 minutes.")
    parser.add_argument("--parallel", type=int, choices=range(1, 9), default=1,
                        metavar="1-8", help="Maximum simultaneous file transfers (default: 1).")
    arguments = parser.parse_args()
    try:
        with single_instance():
            asyncio.run(main(arguments.watch, arguments.parallel))
    except KeyboardInterrupt:
        print("\nStopped. Run again with the same channel and Drive link to resume.")
        sys.exit(130)
    except subprocess.CalledProcessError as error:
        print(f"\nTransfer paused (rclone exit code {error.returncode}).")
        if error.stderr:
            print(error.stderr.strip())
        print("Verified progress is saved; retry after resolving the error.")
        sys.exit(1)
    except Exception as error:
        print(f"\nBackup paused: {error}\nRun again to resume after resolving the error.")
        sys.exit(1)
