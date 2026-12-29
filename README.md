# Archivist Sync

[![CI](https://github.com/camrun91/archivist-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/camrun91/archivist-sync/actions/workflows/ci.yml)

Foundry VTT v14 module to connect your world to the Archivist service. It provides a guided setup wizard, real‑time bidirectional sync for entities and links, and an in‑client "Ask Archivist" sidebar chat with RAG support.

## Features

- **Guided World Setup (Wizard)**: Validate API key, select an Archivist campaign, and import existing Archivist content (Characters, Items, Locations, Factions, and Recaps).
- **Archivist Hub**: A consolidated hub window with tabs for PCs, NPCs, Items, Locations, Factions, and Recaps, including quick open, permission toggle, and a "Sync with Archivist" button.
- **Ask Archivist Chat (Sidebar)**: A streaming RAG chat tab appears in the Foundry sidebar once the world is configured and initialized.
- **Real‑Time Sync (enabled by default)**: When the campaign is linked and **Real-Time Sync** is on in Module Settings, the GM client mirrors CRUD on Archivist custom journal sheets (PC, NPC, Creature, Item, Location, Faction, Quest, Journal), Location parent changes, linked **Item** updates/deletes, and the Backstory of linked Pathfinder 2e and Starfinder 2e PCs. Actor edits fill in an empty Archivist description but never change an existing one. Foundry Actor create and delete hooks do not auto-create or delete Archivist Character records.
- **Safe Markdown Handling**: HTML from Foundry is normalized to Markdown for API writes; Markdown from Archivist is converted to sanitized HTML when writing back to Foundry.
- **Journal Sheets & Linking**: Custom journal sheets for Characters (PC/NPC), Items, Locations, Factions, and Recaps with drag‑and‑drop linking between sheets. Links are bidirectionally synchronized with Archivist. Location nesting is supported via parent/child and associative links. GM-only Notes tab on every sheet.
- **Projection (optional)**: System‑agnostic projection of Archivist descriptions into the best-matched core Actor/Item/Scene description field using adapters and schema heuristics; when no compatible field exists, as on Pathfinder 2e and Starfinder 2e PCs, the Archivist journal sheet remains the source of truth (sidecar journals are not used).

## Installation

### Manual
1. Download this repository.
2. Place it in your Foundry data folder at `Data/modules/archivist-sync/`.
3. Restart Foundry and enable the module in your world’s Module Settings.

### Manifest URL

Foundry v14 (current line):

`https://github.com/camrun91/archivist-sync/releases/download/v14-latest/module.json`

Foundry v13 (legacy line, maintained on `release/v13`):

`https://github.com/camrun91/archivist-sync/releases/download/v13-latest/module.json`

> Each `*-latest` URL becomes live with the first stable release on its track. Until
> then, existing v13 installs continue to work through
> `https://github.com/camrun91/archivist-sync/releases/latest/download/module.json`,
> which stays pinned to the v13 line.

### Beta Releases (Testing)

Want to try the latest features before they're officially released? Install the beta channel with automatic updates:

**Beta Manifest URL (with auto-updates):**
```
https://github.com/camrun91/archivist-sync/releases/download/beta-latest/module.json
```

**Installation:**
1. In Foundry VTT, go to **Add-on Modules**
2. Click **Install Module**
3. Paste the beta manifest URL above
4. Click **Install**

✨ **Automatic Updates**: Once installed, Foundry will automatically detect and prompt you to install new beta releases. No need to reinstall or change the manifest URL!

⚠️ **Note**: Beta releases may contain experimental features or known issues. They are not published to the official Foundry VTT package repository. You can switch back to the stable release at any time by uninstalling the beta and installing the production version.

## Getting Started

### 1) Launch World Setup
When you first load a world with the module enabled, the World Setup wizard will launch automatically. You can also launch it manually via Game Settings → Module Settings → Archivist Sync → "Run World Setup Again".

### 2) Run the World Setup wizard
The wizard guides you through:
- API key validation (stored as a world setting, obfuscated in the UI)
- Loading your Archivist campaigns
- Selecting the campaign to link
- Importing existing Archivist content into Foundry (Characters, Items, Locations, Factions, and Recaps)

When you complete setup, the world is marked "initialized", which enables the sidebar chat and activates real-time sync for supported documents.

### 3) Ask Archivist chat (Sidebar)
After initialization, an "Archivist Chat" tab appears in the Foundry sidebar. It streams responses as you type. Chat availability requires all of:
- API key configured
- An Archivist campaign selected
- World initialization completed via the setup wizard

![Ask Archivist Chatbot](https://assets.myarchivist.ai/foundry%3Achatbot.png)

### 4) Archivist Hub
Open the Archivist Hub from Scene Controls or the Journal directory header button. The hub provides:
- Tabs for PCs, NPCs, Items, Locations, Factions, and Recaps
- Quick open and permission toggle for each entry
- "Sync with Archivist" button to reconcile your world:
  - Create any missing Character (PC/NPC), Item, Location, Faction, and Recap sheets
  - Update sheet titles and info when changed in Archivist
  - Reconcile structural Location parent/child via `parent_id`
  - Synchronize sheet‑to‑sheet links to match Archivist Links

![Archivist Hub](https://assets.myarchivist.ai/foundry%3Ahub.png)

![Sync Manager](https://assets.myarchivist.ai/foundry%3Async-manager.png)

### 5) Real‑Time Sync
Real-time sync is **enabled by default** and can be turned off under Module Settings. When active, the GM client mirrors events on linked Archivist journal sheets and related data:
- Create/Update/Delete on Archivist sheets: Characters (PC/NPC/Creature), Items, Locations, Factions, Quests, Journals
- Update/Delete on linked Foundry **Items** (including description patches when a linked Item changes)
- Archivist character descriptions: Archivist's AI maintains these, so the module
  protects them.
  - An edit to a Foundry Actor's description sends it to Archivist only if the
    Archivist description is empty. An existing description never changes. For
    Pathfinder 2e and Starfinder 2e, this sends a PC's visible biography fields
    other than the Backstory, or an NPC's blurb and public notes.
  - World Setup does the same when you link an Actor to an existing character.
  - An edit to the text of an Archivist character sheet updates the description
    only if Archivist still has the text that Foundry last knew of, or has none.
    Otherwise the edit stays in Foundry and a warning tells you. To continue, copy
    your edit. Then sync the sheet from Archivist or clear the description in
    Archivist, and edit the sheet again. Clearing the sheet does not clear the
    description.
- Pathfinder 2e and Starfinder 2e Actors:
  - A PC's Backstory syncs with the separate Backstory field in Archivist. Edits
    sync after a one-second pause. Clearing a visible Backstory clears it in
    Archivist.
  - An edit replaces the backstory in Archivist only if Archivist still has the
    text that Foundry last knew of, or has none. An image, a link, or a secret
    that was added in Archivist also counts as a difference. If the text is
    different, the edit stays in Foundry and a warning tells you. To continue,
    copy your edit. Then save the Archivist backstory in the PC's Backstory, or
    clear the backstory in Archivist. Wait a few seconds, then edit the Backstory
    again.
  - Archivist accepts up to 20,000 characters. World Setup creates a PC with a
    longer Backstory without it, and warns you.
  - These systems hide the Backstory by default, and a hidden Backstory does not
    sync. To sync it, select its eye icon on the Biography tab of the character
    sheet, then edit it. Changing visibility does not sync by itself.
  - A backstory from Archivist goes into a marked block in the PC's Backstory. Any
    text you already have there stays. After that, only edits inside the block sync.
  - The module never writes to a PC's Appearance or other biography sections. The
    Archivist description of a PC is only on its Archivist sheet.
  - Archivist descriptions of NPCs go to their private notes.
- Notes:
  - Secret blocks in HTML text and Markdown journal pages do not sync unless they are revealed to players
  - When several GMs are connected, only the active GM's client sends Actor backstories
  - Runs only for GMs, only when a campaign is selected, and only while **Real-Time Sync** is enabled
  - Foundry Actor create and delete do **not** auto-create or delete Archivist Characters
  - Associative sheet drag-and-drop link/unlink actions call the Archivist API directly; Location parent changes require **Real-Time Sync** to be enabled
  - Images are submitted only if the source is an https URL
  - Recaps are read-only for create/delete operations

## Import a map into a Scene

As a GM in a connected Foundry v14 world, choose **Create Scene from Archivist Map** in the Scenes directory. To replace a background, right-click an existing Scene and choose **Update Background from Archivist Map**, then select the Scene Level.

Choose the map, export view, and layers. The default export includes the base image and Archivist fog. A new Scene uses the exported image dimensions and hides Foundry's grid lines when the PNG includes the Archivist grid. When replacing a background, Foundry fits the PNG to the existing Scene dimensions and keeps the Scene's native grid settings.

The module copies the PNG to `worlds/<world-id>/archivist-maps` on the Foundry host. GM exports, individual player exports, and exports with fog disabled can expose hidden map content to anyone who can access the image URL. Previous imports stay in Foundry storage because other Scenes may still reference them.

If Foundry takes longer than 30 seconds to upload a map, the module reports a timeout and lets you retry. Foundry may still finish writing the prior file. On secure browser origins, a retry reuses that file if the PNG bytes match. The timed-out attempt leaves the Scene background as it was.

## Journal Sheets

The module provides custom journal sheets to organize and link your campaign data:

- **Character**: PC/NPC overview sheet with linked Actor support (drop onto active Scene), character info, and relation tabs (PCs, NPCs, Factions, Items, Locations)
- **Item**: Item summary sheet with linked Item support and relation tabs
- **Location**: Supports structural nesting (parent_id), ancestor/descendant trees, associative Location↔Location links, and linked Scene support (toggle active Scene)
- **Faction**: Faction summary sheet with relation tabs
- **Recap**: Session summary page bound to an existing Game Session (edits apply through real-time sync - create/delete are local to Foundry and will not create/delete Game Sessions in Archivist)

![Custom Journal Sheet](https://assets.myarchivist.ai/foundry%3Acustom-sheet.png)

All sheets include:
- **GM Notes tab**: Private notes visible only to GMs with rich text editing
- **Drag‑and‑drop linking**: Drop any custom sheet, Journal entry, or Journal page, onto another to create bidirectional links
- **Real-time sync**: Link/unlink actions automatically create/delete Link records in Archivist

### Structural vs. associative location links

- **Structural hierarchy**: Uses the Location `parent_id` chain to build parent/child relationships
- **Associative links**: Non‑hierarchical relations between locations for cross‑reference

## Settings Overview

Available in Game Settings → Module Settings → Archivist Sync:

- **API Key** (world): Your Archivist API key (obfuscated in the UI for security)
- **Allow GM private journal context in chat** (world): When enabled, GM chat requests include private journal context during retrieval; non-GM requests never include it.
- **Run World Setup Again** (menu): Reset initialization and relaunch the setup wizard
- **Project Descriptions** (world): When enabled during World Setup (or via the equivalent setting), append an Archivist section into the best-matched system description field on linked Actors/Items. Pathfinder 2e and Starfinder 2e PCs get only their Archivist backstory.
- **Real-Time Sync** (world): Toggle automatic mirroring of linked sheet CRUD, Location parent changes, linked Item updates/deletes, and PF2e/SF2e PC backstory edits to Archivist. Associative link/unlink from sheet drag-and-drop uses the API directly regardless of this setting.

## API Details

The module communicates with the Archivist API:

- **Base URL**: `https://api.myarchivist.ai/v1`
- **Auth Header**: `x-api-key: <YOUR_API_KEY>`
- **Supported Operations**:
  - Characters, Items, Locations, Factions: CREATE, READ, UPDATE, DELETE
  - Links: CREATE, READ, DELETE (bidirectional sync between sheets)
  - Sessions (Recaps): READ, UPDATE (title/summary only; no create/delete)
  - Ask (RAG Chat): POST to `/ask` with streaming support

Examples (representative; bodies vary by type):

```json
// Create Character
{
  "character_name": "Elowen",
  "description": "...markdown...",
  "image": "https://...",
  "campaign_id": "<id>"
}
```

```json
// Ask (RAG chat)
{
  "campaign_id": "<id>",
  "messages": [
    { "role": "user", "content": "Who is the duke?" }
  ],
  "stream": true,
  "gm_permissions": false
}
```

## Compatibility

- **Foundry VTT**: v14 (minimum 14.359; verified 14.359)
- **Game Systems**: System-agnostic with built-in adapters for common systems

## Security & Permissions

- The API key is stored for the current world and in this browser. An empty copy is filled from the other on load. The value is obfuscated in the UI.
- Real‑Time Sync and the "Sync with Archivist" button execute only on GM clients.
- The sidebar chat is available to all users once the world is configured and initialized.
- GM chat requests can include private journal context during retrieval when the GM setting is enabled; non-GM requests always send `gm_permissions: false`.
- All requests use HTTPS endpoints with CORS-safe headers and exponential backoff on `429` and network failures.

## Troubleshooting

- “Chat not available”: Ensure API key is set, a campaign is selected, and the world has been initialized via the setup wizard.
- “Rate limited (429)”: The module automatically retries with exponential backoff and jitter; wait and retry if necessary.
- “CORS error”: Your server must allow browser requests from your Foundry origin for API routes.
- “Images missing”: Only https image URLs are sent to Archivist; local file paths are ignored for API writes.

## Development

### Setup

1. Install Node.js 18.x or 20.x (or use `.nvmrc` with `nvm use`)
2. Install dependencies: `npm install`

### Code Quality

This project uses ESLint and Prettier for code quality and formatting:

```bash
# Check for linting issues
npm run lint

# Auto-fix formatting issues
npm run lint:fix
```

### Continuous Integration

GitHub Actions automatically runs on all pushes and pull requests:
- **Linting**: Checks code style and catches common errors
- **Validation**: Ensures module.json is valid and required files exist

### Projection Subsystem (for developers)

- Files:
  - `scripts/modules/projection/adapter-registry.js`
  - `scripts/modules/projection/slot-resolver.js`
  - `scripts/modules/projection/merge.js`
- Runtime API:
  - `window.ARCHIVIST_SYNC.projection()` → returns resolver with `pickDescriptionSlot(doc)` and `projectDescription(doc, html)`

See [CONTRIBUTING.md](CONTRIBUTING.md) for more details.

### Key Files

```
archivist-sync/
├── module.json
├── package.json                             # Dependencies and scripts
├── .eslintrc.json                           # ESLint configuration
├── .prettierrc.json                         # Prettier configuration
├── scripts/
│   ├── archivist-sync.js                    # Module bootstrap (sidebar tab, availability, RTS listeners, hub, setup)
│   ├── modules/
│   │   ├── config.js                        # Constants and setting keys
│   │   ├── settings-manager.js              # Registers settings and availability checks
│   │   ├── journal-manager.js               # Journal entry creation and updates
│   │   ├── archivist-text.js                # Decides whether an edit may replace text in Archivist
│   │   ├── utils.js                         # Utility functions (HTML/Markdown conversion, etc.)
│   │   ├── links/
│   │   │   ├── helpers.js                   # Sheet link helpers (flags + bidirectional updates)
│   │   │   └── indexer.js                   # In‑memory link index (fast lookups from local flags)
│   │   ├── sheets/
│   │   │   └── page-sheet-v2.js             # DocumentSheetV2 custom sheets (Entry/PC/NPC/Item/Location/Faction/Recap)
│   │   ├── toc/
│   │   │   └── toc-window.js                # Archivist Hub window (ApplicationV2)
│   │   └── reconcile/
│   │       └── reconcile-service.js         # Full sync reconciliation service
│   ├── services/
│   │   └── archivist-api.js                 # API client with throttling and retries
│   ├── dialogs/
│   │   ├── world-setup-dialog.js            # Guided setup wizard
│   │   └── ask-chat-window.js               # Sidebar chat UI logic
│   └── sidebar/
│       ├── ask-chat-tab.js                  # Sidebar tab registration
│       └── ask-chat-sidebar-tab.js          # Sidebar chat component
├── templates/                               # Handlebars templates (sheets, hub, dialogs)
└── styles/archivist-sync.css
```

## License

MIT

## Support

- **Issues**: Report bugs or feature requests on the [GitHub Issues](https://github.com/camrun91/archivist-sync/issues) page
- **Documentation**: Visit [developers.myarchivist.ai](https://developers.myarchivist.ai) for API reference

## Contributing

Please see [CONTRIBUTING.md](CONTRIBUTING.md) for detailed contribution guidelines, including:
- Development setup
- Code style requirements
- Pre-commit checklist
- Pull request process

---

Remember to update `module.json` URLs (`url`, `manifest`, `download`, `bugs`) to point to your repository and releases.
