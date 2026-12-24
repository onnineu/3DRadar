# Flight Radar 3D

Live aircraft positions from around the world on an interactive 3D Earth. Every aircraft on the globe comes from a real receiver network; nothing is simulated, and when data is late or missing the interface says so.

## Run it

You need Node.js 22 or newer.

```bash
npm install
npm run build
npm start          # http://localhost:8080
```

The world fills with traffic within a few seconds. Leave the server running: it records what it sees, and that recording is what the timeline plays back.

`npm run dev` starts the same thing with live reload on http://localhost:5173. `npm test` runs the tests. A `Dockerfile` is included.

The server has to be able to reach these hosts:

| Purpose | Hosts |
|---|---|
| Aircraft | `opensky-network.org`, `auth.opensky-network.org` (with an account), `api.adsb.lol`, `api.airplanes.live`, `opendata.adsb.fi` |
| Weather and clouds | `aviationweather.gov`, `api.rainviewer.com`, `tilecache.rainviewer.com`, `clouds.matteason.co.uk` |
| Imagery and photos | `tiles.maps.eox.at`, `gibs.earthdata.nasa.gov`, `api.planespotters.net` |

Any of them can be missing. The app keeps going with the rest and shows which source is down.

## The hosted versions

The same app can run without a computer of your own.

### Render

[Create the service](https://render.com/deploy?repo=https://github.com/onnineu/3DRadar) on Render's free plan. `render.yaml` holds the settings, and Render asks for one value, an adsb.lol key. An anonymous key from https://www.adsb.lol/mmb is enough and lasts 30 days; put the next one under Environment in Render's dashboard.

The free plan sleeps after 15 minutes without visitors and takes about a minute to wake up. It has no disk, so the timeline starts empty after each sleep.

### Netlify

Ready but not published. `netlify.toml` and `netlify/server/index.ts` run the Node server as a [Netlify Server](https://docs.netlify.com/build/server/). It differs from running the server yourself:

- **It sleeps while nobody watches.** The first visitor wakes it, so recordings cover only the time somebody was watching. They are kept in Netlify Blobs for 24 hours.
- **Limited hours.** Netlify counts the time the server is awake against credits shared by every site of the account. The server therefore closes itself after 40 hours in any 31 days and says when it opens again. Set `HOURS_PER_MONTH` on the site to change that. A tab that has been hidden for five minutes lets go of the server.
- **It needs an adsb.lol key.** An anonymous one from https://www.adsb.lol/mmb is enough and lasts 30 days. The app asks for a key when nothing else delivers positions, checks it with adsb.lol and keeps it on the server.
- **Map pictures** load straight from their publishers instead of through a cache.

### Cloudflare

https://flight-radar-3d.connectai.workers.dev runs on Cloudflare's free plan. To publish your own copy:

```bash
npm run build:cloud
npx wrangler deploy
```

What to know about it:

- **One network.** Only adsb.lol answers requests from Cloudflare. adsb.fi refuses them and OpenSky does not reply.
- **It needs a requested key.** adsb.lol counts requests without a key per internet address, and Cloudflare's addresses are shared, so that quota is normally used up by others. It also refuses anonymous keys through Cloudflare. Ask for a free key at https://www.adsb.lol/request and paste it into the app.
- **Slower updates.** With 500 requests a day the world refreshes about every 60 to 80 seconds while someone watches.
- **Recording** runs while someone watches, then every 15 minutes for a day after the last visit.
- **Map pictures** load straight from their publishers, as on Netlify.

## Optional: an OpenSky account

The app runs without any account. Without one, OpenSky allows 400 credits a day, so the server takes one of its global snapshots every 15 minutes and relies on the community networks in between. A free account raises that to one every 90 seconds and fills the last hour of the timeline on first start. Copy `.env.example` to `.env` and add the client ID and secret from your OpenSky account page.

## How fresh the positions are

| Network | Limit seen in December 2026 | How the server uses it |
|---|---|---|
| adsb.lol | 500 requests a day per internet address | One request lists about 8,500 aircraft worldwide. The quota is spread over the day, roughly every 80 seconds while someone is watching and every few minutes otherwise |
| adsb.fi | 1 request a second | Areas of 250 nautical miles, always where the most aircraft have waited longest. The aircraft you select and the area you zoom into are refreshed every few seconds |
| airplanes.live | API key required | Off until you set `AIRPLANESLIVE_API_KEY`. Written to its published interface but not tested with a key |
| OpenSky | 400 credits a day, 4,000 with an account | Global snapshot |

The current state of each network, and any limit reached, is shown when you click the connection status under the aircraft count.

## Controls

| | |
|---|---|
| Turn the globe | Drag: the place you take hold of stays under the cursor and north stays up. Let go of a quick drag and it glides on for a moment; click to stop it. Arrow keys work too |
| Zoom | Scroll, pinch or double-click towards a place. On touch also: tap twice and drag |
| Tilt and turn | Right-drag, middle-drag or Shift-drag, around the place under the cursor. On touch: two fingers up or down, or twist |
| Select | Click an aircraft, an airport or a route |
| Search | `/`, then a flight number, callsign, airline, registration, model, airport name or code |
| Global view, north up, deselect | `H`, `N`, `Esc` |

## What the data can and cannot tell you

- **Coverage** depends on volunteers' ground receivers. Oceans, deserts and some countries have gaps, and some aircraft do not broadcast a position at all. The count is aircraft *these sources* see, not all aircraft flying.
- **Position** is the newest fix from any network. Between fixes the marker moves along its last reported track and speed for up to three minutes, then stops and fades. After 15 minutes without a fix it is removed.
- **Origin and destination** are not broadcast by aircraft. They come from a community-maintained table of callsigns and are shown only when the aircraft's position fits the route. Some will be missing and a few may be out of date.
- **Arrival time** is an estimate: remaining distance divided by current ground speed. **Departure time** is the first airborne position received near the origin. No open source publishes schedules, so scheduled times are marked as not available.
- **Commercial, cargo, private and so on** are worked out from callsign, aircraft type and registry data.
- **Private owners** are never shown, only organisations. Aircraft on the FAA privacy lists have their operator withheld.
- **History** starts when the server starts. Gaps in the recording stay gaps.

Not for navigation.

## How it works

```
aviation networks ─┐
weather, imagery ──┤→ server/ (Node) ── binary WebSocket, once a second ──→ src/ (React + Three.js)
routes, registry ──┘      └─ recorder ── ten-minute chunks ────────────────→ timeline
```

- `server/scheduler.ts` spreads requests to stay inside each network's limits, backs off on errors, and slows down when nobody is watching. `server/sweep.ts` chooses the next area.
- `server/service.ts` is the application itself: live store, polling, recording and the API. `server/index.ts` runs it on Node and adds HTTP, WebSocket and the image cache.
- `src/net/recording.ts` answers the app's requests from the files of a page without a server.
- `cloud/worker.ts` runs the same service on Cloudflare, in one Durable Object that all visitors share.
- `server/store.ts` merges the networks; the newest fix wins.
- `src/engine/` draws the globe. Aircraft are GPU instances that move in the vertex shader, so the frame rate does not depend on how many there are. Geometry is computed relative to the point in view, which keeps it steady from whole-Earth down to a runway and lets the globe unroll into a 2D map.
- `scripts/build-data.ts` rebuilds the airport, airline, route, registry and airspace tables: `npm run data`.

## A page without a server

`npm run build:page -- http://localhost:8080` turns what a running copy of the app has recorded into `dist-page/`: the whole app as plain files, for places where a page may not contact any server. It shows real flights from that recording, says everywhere that they are recorded and not live, and starts again at the end.

- Let the app run with `SOURCES=adsblol HISTORY_INTERVAL_S=60` for as long as the page should last. Positions from the other networks are left out, because only adsb.lol's licence lets a recording be passed on. An hour takes about 14 MB.
- Weather reports and clouds are those of the moment of the build. Rain radar, aircraft photos and close-up satellite pictures need the internet and are not included; the map is NASA's Blue Marble at about 1 km per pixel over Europe, North America and Asia.
- The page holds no keys. Everyone who can open it can read all the data in it.

## Sources and licences

| Data | Source | Terms |
|---|---|---|
| Positions | [OpenSky Network](https://opensky-network.org) | Research and non-commercial use |
| Positions | [adsb.lol](https://adsb.lol) | ODbL 1.0, which also covers recordings made from them |
| Positions | [airplanes.live](https://airplanes.live) | Non-commercial use |
| Positions | [adsb.fi](https://adsb.fi) | Personal, non-commercial use, with attribution |
| Routes, airlines | [Virtual Radar Server standing data](https://github.com/vradarserver/standing-data) | See repository |
| Aircraft registry, types | [tar1090-db](https://github.com/wiedehopf/tar1090-db) | See repository |
| Airports, runways | [OurAirports](https://ourairports.com/data/) | Public domain |
| Airspace | [VAT-Spy Data Project](https://github.com/vatsimnetwork/vatspy-data-project) | CC BY-SA 4.0 |
| Weather | [aviationweather.gov](https://aviationweather.gov), [RainViewer](https://www.rainviewer.com) | US public domain; RainViewer for personal use |
| Clouds | [Matt Eason's live cloud maps](https://github.com/matteason/live-cloud-maps) | Contains modified EUMETSAT data |
| Imagery | NASA Blue Marble; [Sentinel-2 cloudless](https://s2maps.eu) by EOX | Public domain; CC BY-NC-SA 4.0, contains modified Copernicus Sentinel data 2020 |
| Night lights | [Solar System Scope](https://www.solarsystemscope.com/textures/) | CC BY 4.0 |
| Photos | [Planespotters.net](https://www.planespotters.net) | Credit and link shown with each photo |

Several of these allow non-commercial use only. Check them before using the app for anything commercial.
