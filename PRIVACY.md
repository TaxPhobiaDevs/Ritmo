# Privacy Policy — Ritmo Desktop

*Last updated: December 2026*

Ritmo Desktop (`TaxPhobiaDevs/Ritmo`) is an open-source, client-side desktop music player. Your privacy is respected by design: the application runs locally on your device and does not operate tracking, advertising, or analytics servers. The optional online features (Rooms, friends and chat) use a server run by the project; section 3 says what it keeps.

## 1. Local Data
Your library, playlists, listening history, settings, and preferences are stored locally on your computer. Sensitive session tokens are encrypted using your operating system's native credential storage (Windows DPAPI / macOS Keychain / Linux Secret Service). On Android they are encrypted with a key kept in the app's private storage, which other apps can't read and which is left out of Android's backups.

On Android, Ritmo asks for access to your audio files only when you choose a folder. A file you open with Ritmo from another app is copied into the app's private storage; removing it from **Opened files** deletes the copy.

## 2. Google OAuth & Google Drive Sync (Optional)
If you choose to sign in with Google to enable cloud sync, Ritmo requests only the minimum OAuth scopes required:

- `openid`, `email`, `profile` — used solely to identify your account and display your name/email inside the app.
- `https://www.googleapis.com/auth/drive.appdata` — used exclusively to store and synchronize your Ritmo library, playlists, settings, and listening history inside a hidden, app-specific folder in **your own personal Google Drive**. Ritmo cannot view, read, modify, or delete any other files in your Google Drive.

Authentication uses the OAuth 2.0 installed-app flow with PKCE directly between your device and Google.

## 3. Rooms, Friends & Chat (Optional)
Rooms, friends and chat need an account and run on Ritmo's server, a database hosted by [Supabase](https://supabase.com/privacy). If you sign in with Google, using one of them (or opening a friend link) creates an account there from your Google sign-in, with your Google account's ID, email address, name and picture. If you never use them, no account is created there for you.

**What the server keeps:**
- **Your profile:** display name, picture (unless you turn it off in Settings), friend code, your handle if you choose one, and your privacy choices.
- **Friends:** your friendships and requests, and the people you blocked.
- **Chat:** your messages, replies, reactions and what you share in them, when they were sent, and how far you have read.
- **Shared playlists:** a copy of the name and songs of each playlist you send to a friend. The newest 100 are kept.
- **Presence:** when the app was last active, whether you were away from it, and what you were playing. Only the latest is kept, not a history.
- **Rooms:** the Room's members, queue and recent activity while it is open, and Room invites.

**Who can see it:**
- Friends see your name, picture and handle. They also see when you're online or away, what you're listening to and the Room you're in. **This is on by default**; you can turn it off in Settings under Friends.
- Anyone signed in who enters your exact friend code or handle can find your name and picture, unless one of you blocked the other.
- Only the two people in a chat can read it in the app. Messages are encrypted on their way to the server but are **not end-to-end encrypted**: whoever runs the server can technically read them. Don't send passwords or other secrets.

## 4. Third-Party Services & Data Sharing
- **No selling or sharing:** Ritmo does **not** sell, rent, trade, or share your personal data or Google user data with third parties, advertisers, or data brokers.
- **No external telemetry:** Ritmo does not collect behavioral analytics or telemetry.
- **Music & optional integrations:** Network requests to YouTube Music (and, only if you explicitly choose to connect them, Spotify, Apple Music, or Supabase for Rooms, friends, chat and sync) are made directly from your device to provide playback, metadata, and optional sync features.

## 5. Data Retention & Deletion
- You can sign out or use **Reset App Data** in Settings at any time to wipe all local data and tokens from your computer. This does **not** delete what Ritmo's server keeps.
- Chats stay on the server until they are deleted. Deleting one of your messages removes its text, attachment and reactions from the database; that a message was there stays visible. Removing or blocking a friend does not delete the chat.
- The app has no button to delete your account on Ritmo's server yet. To have the account and everything tied to it deleted, including your messages, ask as described in section 6.
- You can revoke Ritmo's access to your Google account and remove its hidden Drive app data at any time from your [Google Account Permissions](https://myaccount.google.com/permissions) and Google Drive settings (*Manage Apps*).

## 6. Contact
For privacy questions or to ask for your account to be deleted, please open an issue on the project repository. Issues are public: don't put your email address or other personal details in one.
https://github.com/TaxPhobiaDevs/Ritmo/issues
