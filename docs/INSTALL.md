# Installing the SAP Ticket Triage Agent

> ## 🔑 Administrator sign-in
>
> | | |
> |---|---|
> | **Username** | **`admin`** |
> | **Password** | Your unique password (chosen during installation) |
>
> The installer creates this account. Use it to sign in the first time, approve colleagues who sign up, and approve knowledge-base uploads.
> If upgrading an older installation, rotate its administrator password before any remote access (see [Change the admin password](#change-the-admin-password)).

The agent resolves SAP SuccessFactors support tickets. It uses a local AI model (Qwen, through Ollama), a knowledge base of 500 solved cases, and optional search of official SAP documentation. **Everything runs on your computer**: no account, API key or cloud service is needed.

## What you need

- Windows 10/11, macOS 12+ or Linux (64-bit)
- 8 GB of RAM (16 GB recommended) and about **4 GB of free disk space**
- An internet connection during installation (and once more the first time someone uses screenshots or voice, see below)
- 10 to 25 minutes

The installer checks for the rest and helps you install anything missing:

| Software | Why | If it is missing |
|---|---|---|
| Node.js 22+ | Runs the app and the installer | The launcher offers to install it (Windows: winget; macOS: Homebrew) or opens nodejs.org |
| Python 3.11+ | Runs Gate 1, the ticket safety classifier | The installer offers to install it, or shows where to get it |
| Ollama | Runs the Qwen AI model locally | The installer offers to install it |
| git | Only for the optional web search | Shows where to get it; you can skip web search |

## Install

1. **Unzip** the package somewhere you have write access, for example your Documents folder.
2. **Start the installer:**
   - **Windows:** double-click **`install.cmd`**
   - **macOS:** double-click **`install.command`**. If macOS blocks it, right-click it, choose **Open**, then **Open** again.
   - **Linux:** open a terminal in the folder and run **`./install.sh`** (or `bash install.sh`)
3. **Follow the prompts.** Before each step the installer says what it does and why. Press **Enter** to accept the suggested answer, except at administrator setup: choose and confirm a unique password of 12–200 characters. Input is hidden, and the password is never printed. For unattended installation, supply the password through the `INSTALL_ADMIN_PASSWORD` environment variable (from a secret manager or a secure parent process); there is no fallback password.

| Step | What happens |
|---|---|
| 1. Check Node.js | Confirms Node.js 22 or newer |
| 2. Find Python 3.11+ | Finds Python, or helps you install it |
| 3. Install the app's packages | Downloads the Node.js libraries (about 300 MB) |
| 4. Set up the Python environment | Creates `.venv` and installs Gate 1's libraries (about 500 MB) |
| 5. Install Ollama | Finds Ollama, or offers ways to install it |
| 6. Download the Qwen model | Downloads `qwen2.5:1.5b` (about 1 GB, once) |
| 7. Write the configuration | Creates `.env` with the local settings |
| 8. Build the knowledge base | Loads the 10 issue CSVs (500 cases) into the local pgvector database and embeds them |
| 9. Create the administrator account | Creates or resets **`admin`** using the unique password you choose |
| 10. Train Gate 1 | Trains the ticket classifier from the bundled training tickets (1 to 3 minutes) |
| 11. Set up web search (optional) | Installs SearXNG so the agent can search SAP documentation. You can skip it. |
| 12. Build the website | Compiles the web interface |

**Screenshots and voice** need no extra install step. Their packages come with step 3, and each downloads one small model file the first time it is used: about 5 MB for reading screenshots (`.local/ocr`) and about 42 MB for speech (`.cache/models`). After that they work offline. On a computer that will have no internet, use one screenshot and one audio file once while online.

If a step fails, the installer shows the error and lets you **try again**, **skip** the step, or **quit**. Administrator setup is mandatory and cannot be skipped on failure. It remembers finished steps: run it again and it offers to skip them. An older installation must complete the new password step when upgraded; a completed secure administrator step is preserved when you skip finished steps.

When it finishes, it shows the administrator username but not the password and asks whether to start the app.

## Start and stop

- **Start:** double-click **`start.cmd`** (Windows) or **`start.command`** (macOS), or run **`./start.sh`** (Linux). From a terminal, `npm run dev` does the same.
- Wait for **`Everything is running: http://localhost:3000`**, then open **http://localhost:3000** in your browser.
- Sign in as **`admin`** with the password you chose.
- **Stop:** press **Ctrl+C** in that window. It stops the app, the database, Ollama and web search.

## First steps in the app

1. Sign in with **`admin`** and the password you chose.
2. **Resolve a ticket:** type or pick a sample ticket and press **Resolve ticket**. An animated agent in the **Progress** box shows each step. You will see the decision (auto-resolve, review, escalate or BLOCKED), the cited cases and a draft reply. **Search the web** (shown when web search is installed) skips the knowledge base and searches official SAP documentation.
3. **Screenshots and voice:** under the ticket box, **Attach screenshot** reads an error message from an image, and **Speak ticket** or **Attach audio** turns speech into a ticket. Qwen drafts a clean ticket into the box and you choose **Qwen's draft** or the text exactly as read, then press **Resolve ticket**.
4. **Knowledge base:** browse the 500 cases. Only administrators see it at first; managers and users request access and an administrator grants or revokes it.
5. **Import & Review** (managers and administrators): **Add tickets** imports a ticket export or a document, and **Magic import** next to it takes a PDF, web address, screenshot, audio file or pasted text, checks it is about SuccessFactors and has Qwen rewrite it into cases. Both go through the gates, and every draft waits for administrator approval.
6. **Administration:** colleagues who sign up appear here and must be approved before they can use the app. Choose their role (user, manager or admin), and grant or revoke knowledge base access and uploads.
7. **History:** every resolved ticket with its decision, for administrators only. Unsafe tickets are shown in red. Administrators can delete tickets and correct a ticket's Gate 1 label.
8. **Upload approvals** (administrators): approve or reject knowledge-base uploads, label the tickets in the Gate 1 review queue, retrain Gate 1 and watch its pass rate. A retrained model replaces the current one only if it passes the safety checks.

## Colleagues on the same network

The app listens only on your computer by default. For a trusted private network, explicitly start with `npm run dev -- --lan` (or Windows `npm run local -- -AllowLan`); colleagues can then open `http://<your computer's IP>:3000`. Find your IP with `ipconfig` (Windows) or `ifconfig` / `ip addr` (macOS, Linux). Do not open the firewall to the public internet. For remote demos, keep the app local and use an authenticated email-restricted tunnel with approved demo data. A plain public tunnel is not private, even when the app binds to localhost.

## Change the admin password

Stop any external tunnel before changing credentials. With the local database running (for example, start the app locally), open a terminal in the app folder and run:

```
node installer/create-admin.js
```

Enter and confirm the new password at the hidden prompt. For an installation that was previously exposed with an older password, stop the app after rotation and invalidate existing sessions by replacing the local `.local/session.key` (or rotating your configured `SESSION_SECRET`, if set); this signs out all users. Review approved accounts before reopening remote access.

Other account commands: `node scripts/users.js list`, `create <name> <password> --admin --verified` (add `--manager` for a manager), `admin <name>`, `manager <name>`, `user <name>` (set the role), `access <name> grant|revoke` (knowledge base access) and `delete <name>`.

## Troubleshooting

| Problem | What to do |
|---|---|
| "Port 3000 is already in use" | Another copy is running. Close its window, or stop whatever uses port 3000. |
| "Ollama is not installed" after installing it | Open a new terminal window, so the new PATH is picked up, and run the installer again. |
| Python installed but not found (Windows) | Re-run the Python installer and tick **Add python.exe to PATH**, then run the installer again. |
| `python3 -m venv` fails (Linux) | `sudo apt install python3-venv`, then run the installer again. |
| Web search shows "off" | Run `npm run searxng:setup` (needs git), then restart the app. |
| "Voice tickets are not available" or "OCR engine could not start" | The first use downloads a small model (screenshots about 5 MB, speech about 42 MB), so the computer needs internet once. Try again online. Files go to `.local/ocr` and `.cache/models`. |
| **Speak ticket** does nothing or is missing | Browsers only allow the microphone on `localhost` or HTTPS, and only after you allow it. Colleagues using `http://<IP>:3000` should use **Attach audio** instead. |
| Magic import says an address "points to a private or internal network" | By design: the server only reads public web pages, never addresses inside your network. Save the page as a file and add the file instead. |
| Magic import says the text "does not look like SAP SuccessFactors content" | The text had too few SuccessFactors terms, or Qwen judged it unrelated (for example S/4HANA). Nothing was drafted. Add the SuccessFactors part only, or use the ticket import. |
| Answers are slow | The first answer loads the model into memory. A computer with more RAM or a GPU is faster. |
| Anything else | Logs are in the `.local` folder (`ollama.err.log`, `pgvector.err.log`, `searxng.err.log`). Run the installer again: it repeats only what is needed. |

## What is in the package

The package contains the application code, the documentation (including the technical report) and **raw data only**:

- `data/raw/`: the 10 SAP SuccessFactors issue CSVs (50 solved cases each)
- `ai/gate-1/tickets.csv`: the labelled tickets that Gate 1 is trained from

Everything else is built on your computer by the installer: the database, embeddings, the trained classifier, the website build and the AI model. The screenshot and speech models are downloaded the first time they are used. No ticket history, user accounts or settings from another computer are included.

## Uninstall

Delete the app folder. To also remove the shared downloads:

- **Qwen model:** `ollama rm qwen2.5:1.5b`. Uninstall Ollama itself as you would any app.
- **Web search:** delete the `searxng` folder in `%LOCALAPPDATA%` (Windows), `~/Library/Application Support` (macOS) or `~/.local/share` (Linux).
