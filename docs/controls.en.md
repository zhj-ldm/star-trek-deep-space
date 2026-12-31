# Star Trek Deep Space — Controls & Quick Guide

English quick reference. The long-form Chinese guide (with every menu page and editor tutorial) is in [操作指南](操作指南.md).

---

## 1. First run

1. Install the app (see the [README](../README.en.md)).
2. Launch it. If the start screen says **No ships found**, that is expected for a fresh install: the repository/installer bundles exactly one example ship (Galaxy-class) and nothing else.
3. Pick the Galaxy-class and click **Enter Bridge**.

> **Planet surface terrain** toggle (start screen, off by default and persisted): leave it off on low-end PCs — planets render as six smooth low-poly faces without heightmap baking; turn it on to bake 0–15 km relief from each planet's texture.

Ship folder locations:

| System | Path |
| --- | --- |
| macOS | `~/Library/Application Support/Star Trek Deep Space/ships/` |
| Windows | `%APPDATA%\Star Trek Deep Space\ships\` |
| Dev mode | `ships/` in the project root |

---

## 2. Controls

### Flight

| Key | Action |
| --- | --- |
| `W` / `S` | Pitch down / up |
| `A` / `D` | Yaw left / right |
| `Q` / `E` | Roll left / right |
| `↑` `↓` `←` `→` | RCS translate (up/down/left/right) |
| `[` / `]` | RCS forward / backward |
| `O` / `L` | Impulse gear up / down (8 low-speed gears, 6 high-impulse gears) |
| `Z` | Warp engage / disengage |
| `M` | Velocity sync with locked target |
| `=` / `-` | Time scale up / down |
| `/` | Reset camera |
| `C` | Toggle interior (bridge) view |
| `G` | Toggle nose axis helper |
| Mouse drag / wheel | Orbit / zoom camera |

### Weapons

| Key | Action |
| --- | --- |
| Left click | Lock the ship under the cursor |
| `Space` | Phasers |
| `E` | Photon torpedoes |
| `Q` | Forward pulse cannon |
| `` ` `` | Clear lock |
| `N` | Toggle manual aim (fire toward the cursor) |

### Menu

| Key | Action |
| --- | --- |
| `1` – `9` | Enter a menu page / trigger an action |
| `0` | Back one level (in a value field: type `0`) |
| `Enter` / `Esc` | Confirm / cancel numeric input |

---

## 3. HUD

- **Top bar**: the numbered ops menu — breadcrumb on the left, actions in the middle, hints on the right.
- **Left panel**: speed, altitude, vertical speed, throttle, warp, ETA, weapons, shield and hull bars, torpedoes, pulse, time scale.
- **Right panel**: locked target name, range, shield and hull bars.
- **Target reticle**: yellow bracket when locking; a blue three-arc reticle follows the cursor in manual aim.

---

## 4. Flight

- **Attitude** has inertia; releasing the keys stops rotation but the ship keeps its rate until damped.
- **Low-speed RCS gears** (`O`/`L` while in normal impulse mode) are for docking and fine station-keeping; the gear speed is relative to the current sync frame.
- **High impulse**: 6 forward gears plus reverse; `O` to add, `L` to brake.
- **Warp**: `Z` engages after a 2-second charge. Altitude must be ≥ 300 m. Warp factor is set in the menu (`1` → Engines → Warp → Warp factor).
- **Orbit**: navigate to the desired planet, then Menu → Navigation → Enter orbit; set the altitude with the numeric input.
- **Intercept**: lock a ship, then Navigation → Intercept (impulse) or Warp intercept.
- **Docking**: Menu → Docking; pick your port, then a target port. Any attitude key cancels an auto-docking approach.

---

## 5. Combat

- Phasers fire from marked emitter rings/points with a small spread and a recharge time.
- Torpedoes launch from marked tubes; each tube/side has limited ammunition.
- The pulse cannon fires forward bursts and runs on an energy pool.
- Shields regenerate after a break delay; hull damage below zero destroys the ship.
- On destruction you can pick another deployed ship from the same world, or exit to the main menu.

---

## 6. Ops menu pages

| Key | Page |
| --- | --- |
| `1` | Engines: all stop, impulse mode, high impulse gears, warp |
| `2` | Weapons: phasers, torpedoes, pulse, clear lock, manual aim |
| `3` | Navigation: enter/leave orbit, orbit altitude, intercept, warp intercept, velocity sync, wormhole |
| `4` | Systems: time scale, camera reset, colliders, nose axis, key sounds, camera mode, interior view |
| `5` | Docking: ports, targets, undock, cancel |
| `6` | Switch ship (when parent/child ships are available) |
| `7` | Wormhole (when within range) |

---

## 7. Ship editor (quickstart)

1. Start screen → **+ New Ship**.
2. **Import Model** — choose a GLB/GLTF/FBX/OBJ/STL file.
3. Set **hull length**, **nose axis**, class name and HP.
4. Add markers: phaser emitter rings or points, torpedo tubes, pulse ports, shield ellipsoid, nacelle lights, docking ports.
5. Optionally add audio and an interior model.
6. Click **Save Class Folder**, return to the start screen and click **Refresh List**.

The new class can then be placed in a world with the **Scene Editor**.

---

## 8. Scene editor

- Choose a planet in the 3D view, then a ship class to place a unit.
- Placement modes: **orbit**, **fixed near planet**, **deep space fixed**, **patrol route**.
- Set faction (friendly/hostile), altitude, inclination, node, phase and docking target.
- **Save Scene** writes the current world; the start screen lists all deployed units.

---

## 9. Troubleshooting

| Symptom | Fix |
| --- | --- |
| No ships found | Put a ship class folder + `index.json` into the ships directory and click **Refresh List**. |
| Model is invisible | Check the model path in `ship.json` and the **nose axis** setting in the editor. |
| Ship cannot warp | Altitude must be at least 300 m; leave the surface first. |
| High time scale feels slow inside a star system | The time scale is capped at 300× inside a star system by design; it restores outside the system boundary. |
