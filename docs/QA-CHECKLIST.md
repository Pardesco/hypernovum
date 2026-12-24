# Hypernovum Manual QA Checklist

Run in Obsidian against a vault with ≥10 project notes across ≥3 categories, at least one project per
status (active/blocked/paused/complete), one with `projectDir` pointing at a real git repo, one with
open `questions:`, and backlinks between at least two projects. Reference screenshots: `docs/qa-baseline/`
(capture via the Snapshot button per lens).

## Compact list

- [ ] In a fresh test vault, open the city and record `document.querySelectorAll('canvas').length`
      in the developer console. Switch to the list and verify the city canvas disappears.
      Switch back and verify the count returns to its original value. Repeat both ways
      using the header buttons and the **Toggle list view** command.
- [ ] Set **Open the city in** to **Right sidebar**, reopen the view, and resize it to 280 px. Check long titles,
      search, row actions, and vertical scrolling with zero horizontal scrolling.
- [ ] Press `/` with the list focused, search, move with the arrow keys, and open a note
      with Enter. Test an untagged vault for note wording.
- [ ] With consent enabled, try Launch agent, Open terminal, and Copy path on a test project.
      Turn on vault mode and check that all three actions disappear.
- [ ] With agent features enabled, send a test heartbeat, then move the agent into
      waiting while the list is open. Check the row state and warning, **Review and
      decisions**, the needs-input notice, and the waiting status bar count. Click the
      count to reach the review queue. Check that a session in an unlinked folder
      appears in **Unassigned agents** and can be linked to a test project.
- [ ] Keep a row or review button focused during a poll. Check that routine heartbeats
      leave the row in place, and state changes retain focus, scroll, and the search query.
- [ ] With WebGL unavailable, verify that the explanation and **Try again** appear above
      the same list. Then repeat the city interaction checks below after turning WebGL back on.

## Interaction (0.4 behavior — feat/interaction-foundation)

- [ ] Hover building: tooltip + leader line appear; building brightens steadily (no pulse); foundation
      brightens; moving hover A→B leaves A fully restored.
- [ ] Hover foundation plinth: same tooltip; foundation + building hover treatment.
- [ ] **Single-click building: selects — does NOT open the note.** Building gets bright edge glow +
      slight scale-up; all unrelated buildings, foundations, edge glows, and labels dim; inspector fills;
      camera does not move.
- [ ] With NEURAL LINKS on: backlink neighbors of the selection stay undimmed and keep labels.
- [ ] **Double-click building: opens the note (exactly one leaf); selection + dim state persist** when
      you return to the city.
- [ ] Click empty ground: selection clears, every visual restores (compare against baseline screenshot).
- [ ] Escape: clears selection (canvas must have focus — click the city first).
- [ ] Right-click building → menu shows launch choices for detected agents · Inspect project · **Move building** · Open folder ·
      Open note · Focus camera.
- [ ] Move building (context menu): drag repositions with grid snap; indicator shows; Esc exits; clicking
      elsewhere exits; cursor states correct throughout; building glows max while in move mode.
- [ ] Double-click NO LONGER enters move mode.
- [ ] Block drag handle: drag whole category; on release, the click does NOT select/deselect anything.
- [ ] Save Layout: persists; reload view restores block offsets.
- [ ] Inspector ✕: clears selection and dim state (identical to Esc).
- [ ] Keyboard B / S: cycles blocked/stale projects — selection + inspector + camera follow.
- [ ] Space: camera reset; selection cleared.
- [ ] One-time notice "Click selects · Double-click opens" appears on first view open only.

## Game-style interface and neon buildings (0.8)

- [ ] Resize the pane from 1600 px to 280 px, then open the city in the right sidebar. No
      panel or button leaves the pane, and the city stays in view.
- [ ] With the city focused, **N** selects and frames the next agent that needs you, **1** to
      **6** change the lens, and **/** moves to search.
- [ ] Turn vault mode on. The crew panel, **Next** button, and agent legend disappear.
- [ ] Upgrade a vault from 0.7.0. Settings, saved lenses, and moved districts stay, no building
      moves, the buildings change to **Neon** once, and choosing another style afterwards sticks.
- [ ] After the upgrade, an agent with 0.7.0 hooks still appears, and the overview offers to
      update its hooks.
- [ ] Move a building, then filter. Its parts move together, and the district pad and corner
      posts keep their color and position.
- [ ] Run Codex CLI with project hooks: Thinking after a prompt, Waiting at a permission
      request, Your turn after the answer, Complete after `/quit`.

## Lenses & filters

- [ ] All six layers render with matching adaptive legend (Status/Git/Memory/Tasks/Recency/Stack).
- [ ] Lens colors coexist with selection dimming (select while in Tasks lens: lens colors persist,
      unrelated dim).
- [ ] Search + three filter dropdowns narrow the city; "no matches" empty state; Clear filters restores.
- [ ] Selecting a building then filtering it out clears the selection.
- [ ] NEURAL LINKS toggle: violet arcs appear/disappear; arcs pulse gently.

## Status & weather visuals (parity with pre-0.4 baseline)

- [ ] Blocked project: red, pulsing edge glow, glitch shader (if shaders on).
- [ ] Active project with recent commits (git lens): warm/hot glow scaling with churn.
- [ ] Repo with merge in progress: intense glitch + red emissive (pierces dim when something else selected).
- [ ] Stale repo (30d+): dimmed/decayed appearance.
- [ ] Critical-priority building: red roof beacon blinking.
- [ ] Quest gem floats/bobs over questioned projects; resolving a quest fires the emerald shockwave.
- [ ] NOTE (intentional 0.4 change): non-shader buildings use the brighter shader palette now
      (active is brighter green than pre-0.4 baseline).

## Agents

- [ ] Enable agent features in a fresh vault. With only Claude Code and Codex CLI on Obsidian's PATH,
      reopen the city and confirm both the building and Neural Core orb menus show two flat launch
      items, with the selected default first. Select a building with a project folder, Tab to the
      chooser beside **Launch Agent**, and press Enter to open the same choices. Verify the main
      **Launch Agent** button still starts the saved default.
- [ ] Launch the other agent from the building, then from the orb using the folder picker. The terminal
      opens in the chosen folder, the building flashes on its launch, and `.hypernovum/SETUP.md`
      names the selected agent. Verify the CLI receives the prompt to read that file.
- [ ] With only one supported CLI on Obsidian's PATH and no custom command set, reopen the city.
      Confirm each right-click menu has one launch item and the inspector has no chooser.
- [ ] Configure a custom command, then select a detected builtin as the default. The custom command
      appears last in the launch menus. Select **Custom...** in settings and clear the command to remove it.
- [ ] Heartbeat activity: activity indicator appears; artery streams to the building; Neural Core state
      shifts; agent orb orbits the building.
      Orbs only render while pings are fresher than 10s — simulate one from the vault root (PowerShell,
      replace the project name with a real building title):
      `while($true){ node .hypernovum\heartbeat.js --vault="$PWD" --project="Sample Project" --action="editing"; Start-Sleep 5 }`
      Ctrl+C to stop; the orb disappears ~10s later.
- [ ] Agent switcher panel lists installed agents; Prepare vault writes AGENTS.md.

## Fresh-install path (MUST run in a NEW vault, not this repo)

This repo doubles as the dev vault, which is exactly what hid the fact that the heartbeat script
never reached real users. Copy `main.js` / `manifest.json` / `styles.css` into a **brand new vault's**
`.obsidian/plugins/hypernovum/` and run these there.

- [ ] First open shows the consent modal; "Visualization only" starts in vault mode with no agent UI;
      "Enable agent features" enables the agent layer.
- [ ] City opens in a main workspace tab (not the right sidebar).
- [ ] Shaders, bloom, and fog are ON — the city looks like the README screenshots.
- [ ] Command palette → "Install agent heartbeat hooks": writes `<vault>/.hypernovum/heartbeat.js`,
      modal shows a test command and both Claude Code and Codex hook JSON with **absolute paths already filled in** (no
      `<vault-root>` placeholder, no `scripts/heartbeat.js`).
- [ ] Paste the test command into a terminal → an orb appears on the matching building.
- [ ] "Prepare vault for AI agents": AGENTS.md heartbeat section shows the same resolved paths.
- [ ] Re-running "Install agent heartbeat hooks" reports "already up to date".
- [ ] In a fresh vault with agent features enabled, link a disposable Git project.
      Seed its Claude and Codex hook files with unrelated entries. Check the
      inspector status, then open the installer from the inspector, building menu,
      and command palette. Verify the path, summary, expandable JSON and tracked-file
      notice. Cancel and confirm the files are unchanged.
- [ ] Install for Claude and Codex. Install again and verify the second preview
      reports up to date and the files are unchanged. Restart Claude Code and
      review Codex hooks via `/hooks` in a trusted project. Run a tool and check
      that the orb appears without pasting JSON.
- [ ] Confirm removal from the menu or command palette. Verify unrelated hooks
      remain in order. Try again with invalid JSON and verify install and removal
      leave the file untouched.
- [ ] Edit a hook file while a preview is open. Confirm and verify a fresh preview
      appears. Cancel it and check that the edit survives.
- [ ] Launch from a linked project with no hooks. **Not now** launches and offers
      again next time. **Do not ask for this project** launches and persists after
      reload. Verify another project still gets the offer.
- [ ] Start a fresh Obsidian session with Node.js absent from its PATH. Verify
      the preview explains the requirement and disables Install. In vault mode,
      check that project hook actions and the launch offer are absent.
- [ ] In a fresh vault, verify a live legacy Claude hook shows one upgrade row.
      Open its dialog, then dismiss the row and reload Obsidian to verify it stays hidden.
- [ ] Paste the new hook JSON into a test agent configuration. For Codex, review it
      via `/hooks`. Submit a prompt that asks for a tool permission. Check for an
      amber orb, one notice naming the agent and project, `1 waiting` in the
      status bar, and **Needs input** in the review queue and orb tooltip.
- [ ] Leave the request pending for at least one minute. Check that the age
      updates and the notice appears only once. Click the status count and check
      that the city opens or comes to the front with the Needs Attention lens.
- [ ] Approve the request and let the tool run. Check the waiting row and status
      count clear when the tool completes. Finish the turn and check for
      **Your turn** with no notice. Exit the agent and check for **Ended - verify
      the result**.
- [ ] Force-close a Claude Code terminal while a request is waiting. Check that the waiting
      count clears and the session shows **Ended - verify the result**.
- [ ] Close the city during a wait and check the count clears. Reopen it and
      check the count returns without a notice. Turn off **Notify when agents
      need input** and verify a new request still adds to the count. Enable vault
      mode during a wait and check the count disappears and notices stop.

## Project folder resolution

- [ ] A project note at the vault root with no `projectDir`: inspector Git section says
      "No project folder set", Folder/Terminal/Launch/Context/Copy-path buttons are disabled, and the
      city does NOT show the vault's Git stats on it.
- [ ] Right-click → "Set project folder…": prefilled with a sensible guess, saving writes `projectDir`
      to the note's frontmatter and Git signals appear on the next rebuild.
- [ ] A note inside a project folder resolves without any frontmatter.
- [ ] With agent features enabled, set an explicit `projectDir` to a missing test folder. In
      **Attention**, check for **Project folder not found** and use **Set project folder** to
      select an existing folder. Verify the warning clears and agent features can use that folder.
- [ ] Turn on vault mode. Check that the missing-folder warning and folder-picker action are hidden.

## Unassigned agents

- [ ] With agent features enabled in a fresh vault, start an agent in `<project>/src`.
      Check that its orb lights the project building. If a nested project has its own note,
      check that the agent lights the innermost building.
- [ ] Start an agent in an unknown folder. Within one activity poll, check that the city
      overview lists it under **Unassigned agents** with its state and folder name.
      Hover over the name to see the full path. When the agent needs input, check that
      the same actions are available under **Review and decisions**.
- [ ] Click **Make this a building** once. Check that Obsidian creates a project note,
      focuses the new building, and moves the session orb onto it. On Windows, repeat
      with a folder name containing a space and an apostrophe and verify `projectDir`.
- [ ] Use **Attach to existing project** on another unassigned session. Choose a note
      with a different folder, cancel the replacement once, then repeat and confirm.
      Check that the session joins that building and that other note properties survive.
- [ ] Run **New project from folder** from the command palette in project mode.
      Check that the picker opens. Switch to Vault mode and check that the command
      and agent folder actions are unavailable.

## Project frontmatter repair

- [ ] In a fresh vault, use Source mode to make the only project note with `type: project` and
      `projectDir: "C:\Users\x\proj"`. Check that the whole-vault banner reports one unreadable
      project note and opens it when clicked. In the city overview's **Attention** list, check the
      warning has **Open note** and **Fix quoting** actions.
- [ ] Open **Fix quoting** and check the before and after lines. Cancel once and confirm the note
      is unchanged. Confirm the repair and check that only `projectDir` changes, the warning
      clears, and the city switches to project mode. Repeat with a CRLF note if on Windows.
- [ ] Repeat with `projectDir: "C:\new\tmp"`. The project should appear before repair, with a
      quoting warning. After repair, Source mode should show `projectDir: 'C:\new\tmp'` exactly.
- [ ] Check that unquoted paths, single-quoted paths, double-quoted forward-slash paths, and
      lines with trailing comments offer no automatic repair. Confirm quoting repair works in vault mode.

## Performance gating

- [ ] Open the city, then switch to another tab: CPU/GPU use drops (loop paused). Switch back: resumes
      smoothly with no visual jump.
- [ ] Same for collapsing the sidebar (if using the sidebar location) and minimising Obsidian.
- [ ] Select a project and leave the inspector open: buttons stay clickable, text stays selectable, and
      scroll position holds (previously it rebuilt twice a second).
- [ ] A vault where many projects share one repo scans that repo once per rebuild, not once per project.

## Vault mode

Enter via command palette → "Toggle vault mode" (reloads the view), or Settings → Hypernovum →
"Enable vault mode".

- [ ] Agent UI absent; right-click background → Create New Project works; click-focus model still applies.

## Housekeeping

- [ ] No console output during normal operation (set `localStorage.hypernovumDebug = '1'` to see debug logs).
- [ ] Snapshot button saves a titled PNG into the vault.
- [ ] Settings round-trip: toggle each setting, reload view, verify persistence.
