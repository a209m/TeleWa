# TeleWa — WhatsApp-to-Telegram Media Backup Bridge

TeleWa automatically saves **all sent and received WhatsApp media** (photos, videos, voice notes, audio, documents, and stickers) into organized **Telegram Group Topics** — one topic per chat or WhatsApp group.

## Key Features

- **Media-Only Mode:** Plain text messages are skipped to keep your Telegram backup clean; media captions are preserved.
- **Read-Only WhatsApp Safety:** TeleWa never sends WhatsApp messages on your behalf, minimizing account restriction risks.
- **Color-Coded & Organized Topics (No Emoji Clutter):**
  - **Blue topics** for Private Chats (`Name (+201012345678)`)
  - **Purple topics** for WhatsApp Groups (`Group Name`)
  - **`Stickers` Yellow shared topic** for all stickers so they never clutter chat topics
- **Auto-Renaming Topics:** Existing topics automatically update their title once a contact name or phone number resolves (and strip legacy emoji prefixes).
- **Clean Name + Time Captions:** Media captions show `Name · 5:47 PM` (incoming) or `You · 5:47 PM` (outgoing) above any attached WhatsApp caption.
- **Smart Contact & Number Labels:**
  - Saved contact with phone number → `Contact Name (+201012345678)`
  - Saved contact without exposed phone number → `Contact Name (@username)` or `Contact Name`
  - Unsaved contact with phone number → `+201012345678`
  - Unsaved contact without phone number → `@username` or profile display name
- **Multi-Account Support:** Connect multiple WhatsApp phone numbers and back up each one to its own Telegram group.
- **50 MB Guard:** Streams media without saving temp files to disk. Files larger than Telegram's 50 MB bot limit send a text notice with filename, size, and caption instead of crashing.
- **Private & Admin-Locked:** Your Telegram bot silently ignores every user except your `ADMIN_ID`.

---

## Prerequisites

Before you start, make sure you have:
- A **Telegram** account
- A **WhatsApp** account on your phone (for 8-digit pairing)
- A free **MongoDB Atlas** account ([mongodb.com/atlas](https://www.mongodb.com/atlas))
- Node.js **20+** (if running locally via `npm install` and `npm run dev`)

---

## Step 1: Create Your Telegram Bot (`BOT_TOKEN`)

1. Open Telegram and search for **`@BotFather`** (verified blue check).
2. Send `/newbot`.
3. Enter a display name for your bot (for example: `My TeleWa Backup`).
4. Enter a username ending in `bot` (for example: `my_telewa_backup_bot`).
5. Copy the **HTTP API token** `@BotFather` gives you (looks like `123456789:ABCdef...`). This is your **`BOT_TOKEN`**.

> **Tip:** Do not share your `BOT_TOKEN` with anyone.

---

## Step 2: Find Your Telegram Admin ID (`ADMIN_ID`)

Your `ADMIN_ID` ensures only **you** can control the bot and pair WhatsApp numbers.

### Option A — Quick Bot Lookup
1. Open Telegram and message **`@userinfobot`**.
2. Tap **Start**.
3. Copy the **`Id`** number (digits only, for example `123456789`). This is your **`ADMIN_ID`**.

### Option B — Using Your Own Bot (Zero Third-Party Bots)
1. Send any message (like `hi`) to the bot you created in Step 1.
2. Open this URL in your browser (replace `<BOT_TOKEN>` with your token):
   ```text
   https://api.telegram.org/bot<BOT_TOKEN>/getUpdates
   ```
3. Find `"from": { "id": 123456789 }` and copy that number.

---

## Step 3: Set Up Free MongoDB Atlas (`MONGO_URI`)

MongoDB stores your WhatsApp login sessions, contact labels, and Telegram Topic mappings safely so restarts never lose them.

1. Log into [cloud.mongodb.com](https://cloud.mongodb.com) and open (or create) a Project.
2. Click **Create** → choose **M0 Free** → click **Create Deployment**.
3. **Create a Database User:**
   - Go to **Security → Database Access** (or click **Grant access to your database**).
   - Click **Add New Database User** → choose **Password** authentication.
   - Enter a username (for example: `telewa`).
   - Click **Autogenerate Secure Password** (or type a password using **letters and numbers only** — avoiding symbols prevents URL-encoding mistakes), then **copy and save the password**.
   - Under **Built-in Role**, select **`Read and write to any database`**.
   - Click **Add User**.
4. **Allow Network Access:**
   - Go to **Security → Network Access** → click **Add IP Address**.
   - Click **Allow Access from Anywhere** (`0.0.0.0/0`) → **Confirm**.
5. **Copy Your Connection String:**
   - Go to **Clusters** → click **Connect** → **Drivers** → select **Node.js**.
   - Copy the `mongodb+srv://...` string.
   - Replace `<db_password>` with your database user password and add `/telewa` before `?`:
     ```text
     mongodb+srv://telewa:YOUR_PASSWORD@cluster0.xxxxx.mongodb.net/telewa?retryWrites=true&w=majority
     ```
   - Wait ~30 seconds for Atlas to finish deploying user/network changes.

---

## Step 4: Create Your `.env` File

Copy `.env.example` to `.env` and fill in your 3 values from Steps 1–3:

```env
MONGO_URI=mongodb+srv://telewa:YOUR_PASSWORD@cluster0.xxxxx.mongodb.net/telewa?retryWrites=true&w=majority
BOT_TOKEN=123456789:ABCDEF_your_telegram_bot_token
ADMIN_ID=123456789
# Optional: local timezone for media caption timestamps (default uses host clock)
TZ=Africa/Cairo
```

> **Security Warning:** Never commit `.env` or paste your secrets into a public GitHub repository. `.gitignore` already ignores `.env` locally.

Once `.env` is ready and TeleWa is running, continue in Telegram below.

---

## Step 5: Link Your WhatsApp Account(s)

1. Open your Telegram bot in a **private chat** and send `/start`.
2. Tap **`Add WhatsApp Account`** (or send `/add`).
3. Send your WhatsApp phone number **with country code** (for example: `201012345678` or `+20 101 234 5678`).
4. The bot replies with an **8-digit Pairing Code** (valid for 2 minutes).
5. On your phone, open **WhatsApp**:
   - Go to **Settings → Linked Devices → Link a Device**.
   - Tap **Link with phone number instead**.
   - Enter the 8-digit code.
6. Telegram will confirm **`WhatsApp +... is connected!`**

---

## Step 6: Create & Connect Your Telegram Backup Group

Each WhatsApp account needs its own Telegram group with **Topics** enabled.

1. In Telegram, create a **New Group** (you can name it after your phone number, e.g., `WA Backup`).
2. Turn **Topics** ON:
   - Tap the group title → tap the **Edit (pencil)** icon.
   - Scroll down → toggle **Topics** ON → tap **Save**.
3. Add your bot as an **Administrator**:
   - Open **Edit (pencil) → Administrators → Add Admin**.
   - Search for your bot's `@username` (the exact bot you created in Step 1) and add it.
   - Make sure **Manage Topics** is turned ON → **Save**.
4. Inside that group chat, send:
   ```text
   /link
   ```
   - If you have **1 WhatsApp account**, TeleWa connects the group automatically.
   - If you have **multiple WhatsApp accounts**, TeleWa shows buttons so you can tap which number belongs to this group.

*(Optional manual alternative: if you already know your `-100...` group ID, you can run `/setgroup <phone> <chat_id>` in private chat with the bot.)*

---

## Step 7: Manage Accounts & How Backups Work

### Managing Accounts
Send `/accounts` in private chat (or tap **`My Accounts`** from `/start`) to view:
- Live connection status (`Connected`, `Reconnecting...`, `Needs re-link`)
- Connected backup group status
- One-tap buttons to **`Re-link`** (generate a fresh pairing code) or **`Remove`** (disconnect and wipe saved auth/topics from MongoDB)

### What Gets Saved vs Skipped
- **Saved:** Photos, videos, voice notes, audio files, documents/PDFs/archives (up to 50 MB), and any attached text captions — both **incoming (`Name · Time`)** and **outgoing (`You · Time`)**.
- **Stickers:** Grouped neatly into one shared **`Stickers`** topic (yellow) so stickers never create extra chat topics.
- **Skipped:** Plain text messages, text-only replies, WhatsApp Status updates (`status@broadcast`), and WhatsApp Channels (`@newsletter`).
- **Files >50 MB:** Skipped from download; TeleWa sends a warning message in the chat's Topic showing who sent it, the file name, size, and caption.
- **Photos 10–50 MB:** Automatically sent as an uncompressed Telegram Document (Telegram's `sendPhoto` limit is 10 MB).

---

## Bot Commands Summary

| Command | Where to Send | What It Does |
|---|---|---|
| `/start` | Private chat | Opens the guided button menu |
| `/add` | Private chat | Prompts for a WhatsApp number (or `/add 201012345678`) |
| `/link` | Inside backup group | Connects the current group automatically |
| `/accounts` | Private chat | Lists accounts with Re-link & Remove buttons |
| `/help` | Private chat | Shows the in-chat setup instructions |
| `/cancel` | Private chat | Cancels the current prompt |
| `/setgroup <phone> <chat_id>` | Private chat | Manually binds a group ID to a phone number |

---

## Troubleshooting

| Issue | Cause & Fix |
|---|---|
| Bot ignores my commands | Make sure `ADMIN_ID` in `.env` matches your Telegram numeric user ID from `@userinfobot` (no quotes or spaces). |
| `Group must be a Telegram Supergroup with Forum Topics enabled` | Open group title → **Edit (pencil)** → turn **Topics** ON → **Save**, then send `/link` again. |
| `Bot must be an Administrator... "Manage Topics"` | Open group title → **Edit (pencil) → Administrators** → select your bot and enable **Manage Topics**. |
| `Cannot inspect chat ... chat not found` | Make sure you added the **exact bot** for your `BOT_TOKEN` (check its `@username` in `@BotFather`) to the group first, or just send `/link` directly inside the group. |
| Saved contact names are missing for an account linked earlier | Open `/accounts` in Telegram and tap **`Re-link`** once — re-pairing imports your saved contact list into MongoDB. |
| `bad auth : authentication failed` | Verify the DB user password in MongoDB Atlas **Database Access** matches `MONGO_URI` in `.env` (use letters/numbers only in the password). |
| Session replaced (`440`) / Logged out (`401`) | Do not run two copies of TeleWa with the same `.env` at once. If logged out from your phone, tap **`Re-link`** in `/accounts`. |

---

## License

TeleWa is open source under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE).

You are free to use, modify, and self-host TeleWa. Anyone who modifies or runs it as a hosted/network service (including any paid service) must make their full source code available under the same AGPL-3.0 license.
