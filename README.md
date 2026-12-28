# Drive Up (preview)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/atharvacoolkni/dive_up)

The Blueprint builds one static site from the web directory. Choose a free Hobby workspace and check the deployment summary before applying. Monitor included build minutes and bandwidth. Register the resulting HTTPS origin in Google Cloud before testing sign-in. See the [operator guide](web/README.md) for setup and privacy limits. No private credentials belong in the repository or public build.

**[Browser version and release checklist](web/README.md)** · Direct Telegram-to-Drive transfers without rclone. The web preview requires operator setup and live validation. The instructions below cover the original Python version.

Back up selected Telegram chats to a Google Drive folder from your own computer.
Start with one small chat and a private test folder. Check the transcript and open a few files before relying on a backup.

## Windows quick start

1. Install [Python 3.12](https://www.python.org/downloads/) with PATH enabled and [rclone](https://rclone.org/downloads/). If you have WinGet, run the commands below in PowerShell and reopen your terminal.

       winget install --id Python.Python.3.12 -e
       winget install --id Rclone.Rclone -e

2. Extract the project into a private, writable folder outside cloud sync. Double-click **Start_Backup.bat**. It creates a virtual environment and installs Python dependencies.
3. If prompted by rclone, choose **n** for a new remote, name it **backup**, choose **drive**, and follow the browser authorization prompts. Choose access that allows writing to your destination and review the requested permissions. Save the remote and quit configuration with **q**.
4. Get your own API ID and hash from [Telegram API development tools](https://my.telegram.org). Enter them locally and complete Telegram sign-in. Existing installations can keep their .env file.
5. Type **?** to list chats. Enter a number including its prefix, such as **#3**, or use an exact name or channel link. Repeat for more chats. Press Enter to finish.
6. Paste a Google Drive folder link. Check who can access that folder, review the selection, then enter **y**. You do not need to enable public sharing.

## Terminal

On Windows, run Start_Backup.bat --watch --parallel 2 from Command Prompt.
On macOS or Linux, install current rclone and Python 3.10+ and run these commands inside the project.

    python3 -m venv .venv
    .venv/bin/python -m pip install -r requirements.txt
    .venv/bin/python telegram_drive_backup.py

Use --watch to poll every five minutes and --parallel 1 through 8 to set media concurrency. Start with one transfer on low disk space. Stop with Ctrl+C. Run again with the same account, folder and chats to resume.

## What gets saved

Each chat gets its own folder. Sort by name to see numbered media folders in order. Transcript contains UTF-8 JSON Lines files of up to 500 messages each. Each line includes message ID, date, sender ID, reply reference, text or caption, media type and attachment name. Photos and Telegram documents (including videos, audio and stickers) are downloaded separately. Links are saved as text without fetching their targets.

This is an append-only archive. Protected content is skipped. Secret chats, deleted history, reactions, complete poll/contact data, edit history and restoring into Telegram are outside its scope. Later edits and deletions are not synchronized. The app trusts local checkpoints for completed uploads and will not repair files removed from Drive. Use a new destination for a fresh export.

## Privacy and recovery

Only export content you have permission to store. Anyone with destination access may read the files. No additional encryption is applied. Keep one installation per Telegram account. Never share the working directory, .env, private folder, temporary_files, rclone configuration or unredacted terminal output. Session files can grant account access. Use git archive HEAD for source distribution.

The app checks size and MD5 after each upload. Failed transfers can leave unencrypted temporary data on disk. Keep the private folder for resume. If setup fails, check rclone version and rclone listremotes --type drive --exact in a new terminal. Check available disk space, Drive quota and folder permissions. To change the selected remote, close the app and rename private/drive_remote.json before restarting.

Run python -m unittest -v in the activated virtual environment for offline tests.
