# User guide

**English** · [简体中文](USER_GUIDE_CN.md) · [Documentation](../README.md#documentation)

Start with [Installation and pairing](INSTALLATION.md). Open Modex from the sharing panel to browse the same projects and chats on your phone and desktop.

## Projects and chats

### Use the sidebar

The sidebar reads pinned items, workspaces, and chat assignments from Codex Desktop. On mobile, press and hold a project or chat for about half a second to open its context menu. Scrolling cancels the long press. On desktop, right-click the item.

- Open the display options beside **Projects** or **Recent** to group chats by project, show a single list, sort by last update, arrange items manually, or collapse all projects. When dragging a project, the line shows where it will land.
- Select the edit icon beside a folder to start a chat in that project. Each project starts with five chats. Select **Show more** to reveal five more at a time. Once you reach the end, **Collapse** returns to the first five.
- Drag the right edge of the sidebar to resize it. Double-click the edge to restore its default width. Hover over a project to see its path and chat count, pin it, or edit its local display name. Hover over a chat to preview up to two lines of recent activity.
- Use the round control beside a chat to pin or archive it. The context menu also lets you rename or copy a chat, mark it read or unread, move it to a project, create a branch, open a new window, or delete the chat permanently. Unpin items pinned by Codex Desktop in Desktop itself.

### Open an existing chat

You can join a loaded chat while it runs. Historical chats open in preview mode. While the phone is in the foreground, Modex syncs chat and subagent updates every two seconds by default. Choose 0.5, 1, 2, or 5 seconds under **Settings → General → Sync interval**. Live events still update immediately. When Codex supplies local turn records, the sidebar and task board also show activity from other Codex services using the same configuration directory. Modex counts a chat as active when the latest turn is still running and there has been activity within the past 24 hours.

When the shared service loads the chat, your phone connects to it automatically. Once the original window finishes its task, you can also select **Continue chat** to resume manually. If two services have loaded the same chat, check which one owns it in Codex. The indicator next to **Settings** shows connection status. Hover over it to see the service name.

To archive a chat, wait until its task finishes, then open the chat title menu and select the archive action. Under **More → Archived**, you can search, preview, and unarchive chats. Archive changes sync with the connected Codex service.

### Create a project or start a chat

1. In the Windows sidebar, select **New project**. Enter the full path for a new folder with an existing parent, or use **Add existing folder**. Modex opens a chat in the project. Refresh the list on your phone to start chats there too.
2. In a new chat, select the project name in the greeting to search, switch, or create a project. **Work outside a project** uses `.modex/standalone` in your user directory. With multiple services, choose one under **Settings → General → New chat service**. With no configured projects, the first chat uses the host’s launch directory. Your browser remembers subsequent selections, including **Work outside a project**.

Projects come from Codex services, Desktop workspaces, and directories specified with `--project`. You can repeat the option. With no configured projects, new chats default to the startup directory. Paired devices can access all chats listed by the connected services and their associated projects.

## Send and edit messages

### Compose a message

- Messages support Markdown headings, lists, quotations, tables, inline code, and code blocks. The chat preserves line breaks. Copying or editing a message uses the original text.
- Type `/` to see the commands available for this service and chat. Choose `/plan` or `/goal`, enter a task, and send it. A **PLAN** or **GOAL** label appears above the composer. Close the label to leave plan mode or pause the goal. Type `@` to find project files on the host or `$` to select a skill.
- Use `/ask` to request an interactive choice or `/no-ask` to skip interactive questions for this turn. Choose one at a time. Either works with `/plan`. Command approvals still follow the permission setting.
- In **Settings → Advanced**, select a Codex service and open **Allow questions in Default mode**. Changes are written to its `config.toml` and affect new chats in clients that share that configuration. Use the sample prompt in a new chat to test the setting.
- Selected skills appear highlighted in the composer and sent messages. Press ↑ to recall text you sent in this chat and ↓ to return to newer messages or your draft. For multiline text, use ↑ at the start or ↓ at the end. When suggestions are open, the arrows select a suggestion.
- You can stop a new chat immediately after sending. If you stop before the first reply, use the copy or pencil button below your message to copy it or edit and resend it.
- In a new or connected chat, select the model name at the lower right of the composer. Use the slider for reasoning effort. Select the model name at the top of the panel to search or switch models. The slider uses a deeper purple for **Ultra** and a lighter purple for **Persistent**. On supported models, tap ∞ to select **Persistent** and tap again to return to the previous effort. Changes apply to the next turn. Messages sent during generation use the current turn’s settings.
- Select the permission label at the lower left of the composer to choose **Ask for approval**, **Auto-review**, or **Full access**. Full access requires confirmation. When combining it with Ultra, you can switch back to asking for approval. Review the command, file, or extra permissions on the approval card and choose an action offered by Codex. A response from one device closes the card on the other devices.
- When Codex asks a question, select an answer or enter your own when allowed. Select **Submit answers**. **Skip** lets Codex continue. The × at the top right stops the turn. Expand the activity log to review submitted answers.
- Select **+** to choose a photo, take a picture, or attach a file. You can also paste screenshots or drag files into the composer. Each message accepts up to eight attachments of up to 20 MB each. Uploads start on selection. Preview, remove, or retry each attachment as needed. Codex receives PNG, JPEG, WebP, and GIF files as images. Other files are referenced by path on the host.

### Follow progress and revise a turn

After you send a message, the status updates as Codex shares progress. It describes operations such as reading files, searching code, installing dependencies, and running tests. **Compressing context** appears during compaction. The status collapses when the reply starts. Expand an activity entry to inspect commands, file changes, and images.

- Use the copy or pencil button below your message to copy or edit it in place. **Resending an edit replaces the reply and removes later turns.** Devices following that chat update automatically. File changes already made persist. For legacy history, the editor tells you when it will send your edit in a new chat.
- Copy a completed reply or open **…** to select **Branch into new chat** or inspect the resources for that turn.
- Select text in a progress update or final reply and tap **Annotate**. Add an optional comment above the selection and press the up arrow or Enter to save. Reopen a numbered marker to delete the annotation, cancel changes or save edits. The annotation chip and **…** button scroll with the attachments that precede them. Select the chip to find the original passage, or open **…** to review, edit or remove annotations. Send up to eight together. After sending, select a marker to open the corresponding annotation card.

During a pairing, the browser saves draft text, uploaded attachment references, and reading position per chat. On refresh or reconnection, Modex restores the chat and checks delivery. If delivery is uncertain, the draft stays available. Check the chat before resending. Unpairing clears drafts on that device. The changes view prioritizes the live diff for the current turn. After reopening the chat, available diffs depend on the file changes Codex recorded.

The monochrome M on the new chat page occasionally looks around or taps its foot. It follows the pointer, crouches when pressed, and responds to clicks, taps, or keyboard activation with a short animation. It stays still when reduced motion is enabled.

## Task board, diffs, and resources

### Find a task

Filter the **Task board** by project or keyword. The board shows active chats, requests waiting for approval, issues, total chats, completed tasks, and failures. Chat status comes from current progress and the latest turn. Issues accumulate across turns.

Select a chat to inspect its overview, activity timeline, tool calls, changed files, commands, approvals, and issues. Modex counts historical issues in batches while the board is visible. The count pauses when you leave the board or switch tabs and resumes where it left off when you return. Select an entry under **Issues** to jump to that turn.

### Review code and find files

- Open **Chat resources** from the chat title to browse images, video, audio, files, and code changes by type. Select a change to open **Code review** for that turn. Switch turns or use the file tree to find a diff. Select a line or drag across several, then tap **Ask about this** to put the file, line numbers, and code in your draft.
- The panel next to the bell starts collapsed. Expand it to switch between **Chat info**, **Code review**, **Subagents**, and **Terminal**. Drag the left edge to resize it or select **Full view**. Choose a subagent to see its status and conversation.
- In a connected, idle chat, you can run one terminal command at a time from the host. Your phone can show the commands and output. Each entry shows its status and duration. Copy commands and output separately. Long lines scroll horizontally by default. Turn on word wrap at the top of the panel if needed.
- Choose **Manage messages** from the title menu to search the chat, jump to messages, find favorites, quote a reply, or create a branch. On wider screens, hover over a mark on the left of the chat to preview the question and reply. Scroll to preview other turns, click a mark to jump to that turn, or use the bookmark beside the title to save the question. Select **Show more** to expand a long message and **Collapse** to fold it. Pins and favorites added in a browser are stored for that site.
- Paired devices can read project files referenced by the open chat, media in temporary directories, attached images, and local images viewed or generated by tools.

Code blocks use syntax highlighting and wrap by default. The wrap control beside the copy button affects one block. Blocks marked `mermaid` render as diagrams in the current theme and scale to fit the chat. You can zoom in or view the source. If rendering fails, Modex shows the original code. The executable bundles syntax highlighting and diagram resources.

Blue file references include a file icon. Open a linked file to download it. If the host cannot share the file, hover over the reference to see its path and open it in Codex.

## Personalization and notifications

### Language, appearance, and storage

- Modex starts in English. Under **Settings → General → Language**, choose **English**, **简体中文**, or **Follow system**. The desktop app follows the Windows display language and the web app follows your browser’s preferred language. Chinese locales use Simplified Chinese. Other locales use English.
- In **Settings → Appearance**, choose interface and code fonts separately. Choose **Default** to use the Codex font configuration. The default accent is gray. Interface text defaults to 15 px with a weight of 400. You can enter an integer from 100 to 900. Use `Ctrl` with `+` or `-` to zoom in 5% steps, or `Ctrl+0` to restore 100%.
- Appearance settings are local to the device. Under **More colors**, adjust inline code, syntax highlighting, text selection, selected items, interface, and status colors separately for the dark and light themes. Choose a swatch or enter a six-digit hexadecimal value. You can reset each color independently.
- Open **Settings** at the bottom of the sidebar to change Enter key behavior, manage notifications, or unpair. **Upload cache** shows the file count, total size, and number in use across paired devices. Clearing the cache removes unused copies on the host. References to those files in drafts and chat history will expire. Files in use and originals on the phone are preserved.

### Task notifications

A banner appears briefly when a task finishes, fails, or needs an answer or approval. Tap it to open the latest message in that chat. You can turn off **Banners** in **Settings → Notifications**. The bell shows the 30 most recent notifications from this pairing. Select **Mark all as read** to mark them all. Read notifications appear in gray. The host checks other chats every five seconds. If your phone disconnects, you can review notifications after reconnecting.

For lock screen alerts, turn on **Push notifications** and allow browser notifications. Use an HTTPS certificate trusted by your phone. On iPhone or iPad, add Modex to the Home Screen in Safari and open it from that icon; a regular Safari tab cannot receive background push notifications. The browser’s push service delivers the encrypted task status and chat ID even when Modex is not running. With a stable address, restarting the host restores subscriptions for authorized devices. Modex also re-registers a missing browser subscription after reconnecting. Turning push off, revoking a device or letting its pairing expire clears its subscription. Enable push again after pairing again.

## Home screen and network changes

1. On the PC, select **Auto-discovery**. Open the resulting address in your phone’s browser and add it to the home screen. If an existing shortcut uses an IP address, choose **Open the stable address for this device** in **Settings → Network** or **Stable address** on the pairing page. Pair at the new address and add the new icon once. If the old shortcut cannot open, enter the stable address shown on the PC in your phone’s browser.
2. The default **All adapters** mode follows LAN address changes. The host advertises `_modex._tcp.local`, its device ID, and its online status over mDNS. Your phone resolves `modex-<device ID>.local` through the system resolver, then checks the device ID and service status over HTTPS. After changing networks, connect both devices to the same LAN with mDNS support. Keep the same port and Modex configuration directory. If you bind to a specific IP, that address must still be available.
3. The home screen app caches the connection screen and QR scanner. It retries automatically while the PC is offline. If access expires or is revoked, enter a fresh pairing code on that page or tap the scanner icon to the left of the code and allow camera access. If the stable name stops resolving, check client isolation and multicast settings on the router, then Windows inbound rules for UDP 5353 and the Modex HTTPS port on private networks.

## Device authorization

The QR code and pairing code grant a single pairing between them. They expire after five minutes or five consecutive incorrect attempts. Refresh the code or revoke all access in the sharing panel. To disconnect individual devices, open **Settings → Devices** on Windows. In console mode, type `p` and press Enter for a new code, or `r` and Enter to revoke all devices and issue a new code.

Access lasts 12 hours from pairing. With **Auto-discovery**, the PC stores an authorization digest scoped to the device and port and honors the original expiry after a restart. Access through an IP address or the local endpoint ends when the host exits.

## Software updates

Open **Settings → About → Software updates** in the native Windows window. When a new version appears in the lower right, select **View update** to read the release notes in the current interface language.

- **Manual installation** — Select **Check for updates**, then **Download update**. When active tasks finish, select **Restart and update**. Connected devices briefly disconnect during restart and can reconnect afterward. In manual mode, quitting discards the download.
- **Automatic checks** — Modex checks every six hours by default. Choose a one-hour or 24-hour interval, or turn off automatic checks. Manual checks are always available.
- **Automatic updates** — This option is off by default. Enable it to download and verify new releases as they become available and install them when you quit Modex. Minimizing to the tray keeps the current version running. Open Modex again to use the new version, or select **Restart and update** to switch immediately.

Checks use GitHub Releases. If Modex reports that a public stable version is unavailable, check the [releases page](https://github.com/TiiJeiJ8/Modex/releases). If verification fails, check for updates again and retry. For write errors, move the executable to a folder you can write to.
