# Better Spotify Widget & Clock

I thought Spotify's default Android home-screen widget was visually unappealing and lacked cohesion, so I created my own. It's a 4x2 KWGT widget that shows the last song I played and my five most recent playlists and albums as cover tiles. Tapping a tile opens it in Spotify but it doesn't start playing (as it does on the default Spotify widget).

![Widget screenshot](docs/spotify-widget-screenshot.png)

The panel colour is derived from Material You and the accent colour is similarly derived from the album art, and everything is set in JetBrains Mono Nerd Font. There's no progress bar and no Spotify branding. When nothing's playing, the last song stays on screen, dimmed.

## How it works

KWGT widget → Cloudflare Worker → Spotify Web API

KWGT can't safely hold API credentials or handle Spotify's OAuth login, so I used a Cloudflare Worker as a middle-man. It keeps the refresh token in Workers KV, gets a new access token when the old one expires, and sends back one line of text with the fields separated by `;`, which is easy to split in KWGT. The field layout is written out in the top section of `src/worker.js`.

The widget adds the current song's length and title to the feed URL. That way the URL changes every time the song does, and KWGT fetches fresh data instead of reusing its cached copy.

Playlists Spotify makes itself, like On Repeat, often don't return a cover through the API. To get around that, the Worker tries a cover I've uploaded first, then the Spotify API, then Spotify's oEmbed thumbnail, and finally the album art of the last song. Whatever it finds is cached in memory and in KV for a week.

## Routes

| Route                      | What it does                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `/login?k=KEY`             | One-time Spotify login                                                              |
| `/callback`                | Where Spotify sends you back after logging in                                       |
| `/feed?k=KEY`              | The data the widget reads                                                           |
| `/covers?k=KEY`            | Upload your own cover for any playlist                                              |
| `/img/<id>`                | Serves the covers you've uploaded                                                   |
| `/air?k=KEY&lat=..&lon=..` | Air quality in words for the clock (from Open-Meteo, which doesn't need an API key) |

## Built with

JavaScript, Cloudflare Workers and KV, the Spotify Web API, Open-Meteo and KWGT.

## Setting it up yourself

1. Create a Spotify developer app and add `https://<worker-name>.<your-subdomain>.workers.dev/callback` as a redirect URI (`wrangler deploy` prints your exact address)
2. `npm install`
3. `npx wrangler kv namespace create WIDGET` and put the id in `wrangler.jsonc`
4. `npx wrangler secret put SPOTIFY_CLIENT_ID`, then the same for `SPOTIFY_CLIENT_SECRET` and `ACCESS_KEY` (any random string, e.g. from `openssl rand -hex 16`)
5. `npx wrangler deploy`
6. Open `/login?k=YOUR_KEY` once and log in to Spotify
7. Import `widget/better-spotify-widget.kwgt` into KWGT (the font is included) and paste your feed link into the widget's "Feed link" setting

## Clock

![Clock widget](docs/clock.png)

`widget/clock.kwgt` is a matching clock. Its colon glows in the colour of the album art of the song currently playing, and underneath it shows the date, weather and air quality. KWGT doesn't provide air quality, so the clock gets it from the Worker's `/air` route, using your location and refreshing once an hour. To set it up, paste the same feed link you use for the main widget into the clock's Feed link setting in the globals section.

## Demo data

`demo/make-demo-feed.sh` builds `demo/demo-feed.txt`, a fake feed for screenshots or for trying the widget without a Spotify login. Host the file somewhere public (I used a GitHub gist), add `?demo=1` to its raw link, and paste that into the widget's Feed link.
