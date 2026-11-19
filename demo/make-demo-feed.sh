#!/usr/bin/env bash
# Builds demo-feed.txt: fake widget data for screenshots, no Spotify login needed.

albums=(
  "PASTE_ALBUM_LINK_1"
  "PASTE_ALBUM_LINK_2"
  "PASTE_ALBUM_LINK_3"
  "PASTE_ALBUM_LINK_4"
  "PASTE_ALBUM_LINK_5"
)
playing="Word Gets Around"    # name of the first album; use "" for the idle state

line="ok;Basketball Shoes;Black Country, New Road;https://i.scdn.co/image/ab67616d00001e020f4b994c518581bf62157c38;https://open.spotify.com/track/4ShVovnLIlObG43vwaCRkJ"
for u in "${albums[@]}"; do
  u="${u%%\?*}"    # strip the ?si= tracking part
  img=$(curl -s "https://open.spotify.com/oembed?url=$u" | python3 -c 'import sys,json; print(json.load(sys.stdin)["thumbnail_url"])')
  line="$line;$img;$u"
done
[ -n "$playing" ] && line="$line;$playing;1" || line="$line;;0"
echo "$line" > demo-feed.txt
tr ';' '\n' < demo-feed.txt | cat -n