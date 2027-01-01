# Star Trek Deep Space · Star Trek: Deep Space

An Electron + three.js (WebGPU / WebGL2) Star Trek–style space flight, orbital combat and **ship editor** project.

Fly a starship from the surface, reach orbit, go to warp, intercept targets and fight AI ships. You can also bring your own GLB/GLTF/FBX/OBJ/STL models into the built-in editor, mark phaser emitters, torpedo and pulse cannon ports, shields, nacelle lights and docking ports, and save them as fully flyable ships.

> This is a non-commercial fan project. Star Trek and related settings are the property of Paramount / CBS. The repository's Apache-2.0 license covers this project's code and original content only — it does not grant rights to any third-party IP, model, texture or audio asset. > 
> My deepest thanks to the authors of the classic Star Trek game mods, starship models, textures, and related community resources. The work you have created and shared over the years has provided an essential foundation for this project. Without your contributions, this game would not have been possible.

[中文说明](README.md) | **English**

> **Official site: <https://zhj-ldm.github.io/STDS/>**

---

## Features

- **Flight**: attitude inertia, low-speed RCS gears, high-speed impulse (6 gears, up to 400 km/s), warp (TNG formula), circular orbit hold, auto intercept, velocity sync.
- **Planets**: true-scale Earth, terrain LOD, oceans/continents, clouds, atmospheric scattering, the Moon and the rest of the Solar System.
- **Combat**: targeting, phasers (ring / point emitters with spread), photon torpedoes, forward manual-aim pulse cannon, shields/hull HP, shield-break effects and hull explosions.
- **Enemy AI**: two modes per unit in the scene editor — **Fixed** (detect, close in slowly, hold and fire) and **Fighter** (search 50 km for a random hostile, align and charge head-on while firing continuously, breaking away only after closing inside 200 m, then pick the next target; speed limited to low-speed impulse gears 1–5 with smooth banking).
- **Scene editor**: simplified 3D solar-system view to place friendly ships, hostiles and stations on orbits, fixed points, docking ports or warp patrol routes.
- **Stellar map**: friendly ships in green, hostiles in red, region search, and moving patrol markers.
- **Warp intercept**: chase a target at warp with automatic deceleration; low-speed targets switch to velocity sync.
- **Auto docking**: static and moving targets (orbiting stations/ships), tracks the docking port frame by frame and matches target velocity.
- **Camera**: rigid chase / lagged follow (persisted locally), mouse orbit and wheel zoom.
- **Ship editor**: model import, size/nose/HP, emitter rings or points, torpedo/pulse ports, shield ellipsoid, nacelle lights, docking ports, audio, weapon damage, shared-class instances, per-ship overrides, and attached models (import a hangar/etc. model, place/rotate/scale it and bind it to the hull).
- **UI language**: Chinese and English, detected from the system language and switchable at runtime.

---

## Download & install

Get the builds from the GitHub **Releases** page:

| Asset | Description |
| --- | --- |
| `Star-Trek-Deep-Space-<version>-mac-arm64.dmg` | macOS (Apple Silicon) disk image |
| `Star-Trek-Deep-Space-<version>-mac-arm64.zip` | macOS portable archive |
| `Star-Trek-Deep-Space-<version>-win-x64-setup.exe` | Windows installer (built by GitHub Actions) |

### 1. Install the app

- **macOS**: open the DMG and drag `Star Trek Deep Space.app` into Applications. If Gatekeeper blocks the first launch, right-click → Open, or run:
  ```bash
  xattr -dr com.apple.quarantine "/Applications/Star Trek Deep Space.app"
  ```
- **Windows**: run `...-setup.exe` and follow the wizard.

### 2. Ships

The installer and the repository **ship with exactly one example ship** (the Galaxy-class) for demo and testing. No third-party ship models are distributed — see [Ship assets & copyright](#ship-assets--copyright).

To add more ships: open the start screen → **Open Ships Folder**, drop a ship class folder in, or build one in the editor and click **Save Class Folder**, then **Refresh List**.

Ship folder locations:

| System | Path |
| --- | --- |
| macOS | `~/Library/Application Support/Star Trek Deep Space/ships/` |
| Windows | `%APPDATA%\Star Trek Deep Space\ships\` |
| Dev mode (from source) | `ships/` in the project root |

You can also set `ENTERPRISE_SHIPS_DIR` to force a ships directory (portable builds / testing).

The folder should look like:

```
ships/
  index.json          # ship instances placed in the current world
  galaxy/             # the single bundled example ship: Galaxy-class
    ship.json
    galaxy_class_fixed.glb
    audio/
```

---

## Scene editor

Click **Scene Editor** at the top right of the start screen:

- Click a planet in the 3D view (the header shows “Deploy planet”), then click a ship class on the left to add a unit;
- **Orbit**: pick a planet, prograde/retrograde, altitude (each planet has a sensible default);
- **Fixed near planet**: same position as an orbit but does not revolve;
- **Deep space fixed**: absolute position in the star system;
- **Patrol**: several warp waypoints;
- Save the world and return; the start screen lists deployed units as selectable ships.

A *world* is one complete scene. You can create, copy, rename and switch worlds from the start screen; the current world is saved before switching.

---

## Ship editor

Click **+ New Ship** on the start screen (or **Ship Library → + New Ship**):

- Import a GLB/GLTF/FBX/OBJ/STL model;
- Set hull length, nose direction, HP and class name;
- Mark phaser emitter rings or points, torpedo tubes, pulse cannon ports, the shield ellipsoid, nacelle warp lights and docking ports;
- Set weapon damage, audio and interior view options;
- Save the class folder — it becomes immediately selectable and deployable.

---

## Controls

The full key map, HUD description, menu walkthrough and editor tutorial are in:

- [Controls & Quick Guide (English)](docs/controls.en.md)
- [操作指南 (Chinese)](docs/操作指南.md)

Quick reference: `W/S` pitch, `A/D` yaw, `Q/E` roll, `O/L` impulse gears, `Z` warp toggle, `Space` phasers, `E` torpedoes, `Q` pulse cannon, `1`–`9` + `0` on-screen menu, `=` / `-` time scale, `C` interior view.

---

## Project structure

```
src/
  main/            Electron main process (windows, IPC, ship/world storage)
  renderer/        game rendering, flight, combat, planets, start screen, editors
  shared/          physics, scene data, i18n and utils shared by both processes
ships/             ship classes (ship.json + model + optional audio) and index.json
assets/            planets, textures, audio and galaxy data
docs/              guides and design notes
tools/             build and model-check scripts
```

### Ship folder format

Each ship is a class folder containing:

- `ship.json` — class parameters (model, length, orientation, markers, weapons, HP, …)
- the model file (GLB/GLTF/FBX/OBJ/STL)
- optional `audio/` — class-specific weapon sounds

`ships/index.json` stores the instances placed in a world (name, faction, orbit, per-ship overrides).

Recommended way to create a ship: start screen → **+ New Ship** → import the model → mark points and tune parameters in the editor → **Save Class Folder**. See the guide for details.

---

## Ship assets & copyright

**To avoid copyright risk, neither the repository nor the installer distributes any third-party ship 3D models.** The repository keeps a single example ship (Galaxy-class) for demo and testing; all other models, including their history in this repository, have been removed.

The bundled Enterprise-D (Galaxy-class `galaxy`) example model comes from the Bridge Commander mod **Bridge Commander Remastered** (converted from NIF to GLB with this repo's `bc-nif31-extractor`); the model remains the property of its original mod authors and Activision / Paramount and is used for non-commercial demo only. The repository does not distribute any other third-party models — see [ships/CREDITS.md](ships/CREDITS.md) for the full credit list.

Making more ships is easy with the built-in editor — no code changes required:

1. Click **+ New Ship** on the start screen;
2. Import your own GLB / GLTF / FBX / OBJ / STL model;
3. In the editor, drag to set size and nose direction; mark phaser emitter rings/points, torpedo and pulse ports, the shield ellipsoid, nacelle lights and docking ports;
4. Fill in HP, weapon parameters and audio, then click **Save Class Folder**;
5. Go back to the start screen, click **Refresh List**, and the ship is ready to fly (and to deploy in the scene editor).

A typical ship goes from import to flyable in a few minutes.

Only use models and assets you are licensed to use. Star Trek and related names and settings belong to Paramount / CBS; this repository contains no such art assets.

---

## License

This project is licensed under the **Apache License 2.0**, see [LICENSE](LICENSE).

The code and original content are covered by Apache-2.0; the repository contains **no third-party ship models**. If you add third-party models, textures or audio yourself, their copyright remains with their respective authors — verify your own license. Star Trek names and settings belong to Paramount / CBS.
