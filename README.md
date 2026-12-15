# 3D Map Stash 🗺️

I cannot find things in my messy room, and writing them down isn't interesting enough.
Hence I **vibe-coded** a locally hosted web app to remember things in my room through a 3D scan. Tag where each item is kept, then search for it and the view flies to it.

You can load your own 3D scan as a `.ply`, `.spz` or `.splat` file. I made mine on my phone with [Scaniverse](https://scaniverse.com), a free app that produces Gaussian splats.

## Locating an item

![Locating an item](.github/assets/locate.gif)

## Run it

```bash
docker compose up -d --build
```

Then open http://localhost:8080. You can also use your machine's LAN address to open it on a phone.

The container runs as user 1000:1000 so the files in `./data` stay editable by you. If your user id is different, put this in a `.env` file next to `compose.yml`:

```
PUID=1001
PGID=1001
```

## Using it

| To do this | Do this |
|---|---|
| Look around | Drag. Scroll or pinch to zoom. Right-drag or two-finger drag to pan. Double-click a spot to focus on it. |
| Tag an item | Press **+ Tag item** (or `T`), click where the item is, and fill in its name, keywords, place and notes. The **Tag size** slider sets how big the highlighted area is, for example a whole box versus a pen cup. |
| Put several items in one spot | Click a tag, then **+ Add another item here**. |
| Find an item | Press `/` and type. Search allows typos and partial words, so `blak pn` finds "Black pen". Press Enter to fly to the first result. Its tag pulses and the other tags fade. |
| Edit, move or delete an item | Click its tag, then **Edit**. **Move tag** lets you click a new spot. Deleted items go to `data/trash/`. |
| Set the start view | Open **Scans**, then **Save this view as Home**. |

### Taging an item

![Tagging an item](.github/assets/tag.gif)

### On a phone

- The side panel becomes a sheet at the bottom. Tap **⌄** to tuck it away and see the room, and tap **Show** to bring it back.
- **Move tag** (or **Change spot** on a new tag) hides the form while you tap the new spot. Tap **Done** to return to the form with your text kept, then save.
- To get an app icon, open the page in Chrome and choose **⋮ → Add to Home screen**. Chrome only installs it as a full-screen app when the page is served over HTTPS (for example through Tailscale or a reverse proxy with a certificate). Over plain `http://<lan-ip>:8080` you get a home-screen shortcut that opens in a browser tab.

## Updating the scan

When you rescan the room:

1. Open **Scans**, choose **Upload new scan…**, and pick a `.ply`, `.splat` or `.spz` file.
   - The browser converts the file to `.splat` before uploading. Both Gaussian-splat PLYs and plain coloured point-cloud PLYs work.
2. **Auto-align** runs straight away. It shows the current scan in blue and the new one in orange, and the fit score tells you how well they overlap. Above about 90% overlap the alignment is good.
3. To fine-tune the alignment:
   - **Refine** makes a small automatic correction from the current position.
   - **Pick points** lets you click the same spot on both scans, at least 3 times (corners work well). Then press **Line up**.
   - **By hand** gives you a drag gizmo, nudge buttons with a step size you choose, and quick 90°/180° turns.
   - Tick **allow resize** if the two scans were captured at different scales.
4. Choose **Save & switch to new scan**. Your tags stay in place because they are stored in room coordinates, not in the scan's own coordinates.

Older scans stay listed, so you can switch back or re-align them.

**Straighten / re-orient…** rotates the current scan, for example to level a scan that came in tilted. All tags and the Home view move with it.

## The data folder

```
data/
  room.yml              room name, Home view, the scans and the active scan
  items/<id>.yml        one file per item
  scans/<id>.splat      scans, stored as 32-byte-per-splat .splat files
  trash/                deleted items and scans
```

An item file looks like this:

```yaml
name: Black pen
tags: [stationery, writing]
place: Pen cup on desk
notes: ""
position: [-0.3, -0.42, 0.5]      # room coordinates
radius: 0.04                      # size of the highlighted area
view:                             # the camera view used when you fly to the item
  pos: [0.05, -0.2, 0.62]
  target: [-0.3, -0.42, 0.5]
created: 2026-12-15T05:50:41.074Z
updated: 2026-12-15T05:50:41.075Z
```

You can edit, add or back up these files by hand. Changes show up when you reload the page. Extra keys you add are kept. A file that can't be read is listed in the **Scans** panel instead of breaking the app.

Each scan's `transform` in `room.yml` is a column-major 4×4 matrix that maps that scan's own coordinates into room coordinates.

If you drop a `.splat` file into `data/scans/` by hand, it is registered automatically.

## Notes

- Search uses [MiniSearch](https://github.com/lucaong/minisearch). It runs in the browaser and handles typos and as-you-type prefix. Item names count most in the ranking, then keywords, then place, then notes.
- There is no login. Keep it on your home network, or put it behind a reverse proxy that requires authentication.
- Very large scans (several million splats) need a lot of GPU memory, about 64 bytes per splat.
- `.spz` import supports versions 2 and 3. It has not been tested with a real `.spz` file yet.
