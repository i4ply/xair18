# XR18 Stage Deck

A big-button touch screen for running front of house from the stage with a Behringer XR18. It runs on an Android tablet next to Mixing Station and needs no internet at the gig.

- 16 channel faders, Sub and Main LR, with mutes. Hold a dB number to set that fader to 0 dB
- Monitor, sub and effects mixes, returning to the main mix after 30 seconds untouched
- MUTE ALL, MUTE DRUMS, MUTE INSTRUMENTS and ALL FX MUTE, flashing while on
- If every channel in a mute group is already muted, for example in Mixing Station, its button turns green and says UNMUTE. One tap unmutes them all
- BREAK: mutes the band and fades in music from the aux input (17/18). Tap again to fade it out, mute the Music channel and bring the band back. The next BREAK unmutes Music by itself
- If the deck restarts or crashes while BREAK or a mute button is on, the button comes back lit, and one tap brings back only what it muted. Channels unmuted elsewhere in the meantime are left alone. It is remembered for 12 hours
- MORE ME: each tap turns your channel up 2 dB in your own monitor only, up to +6 dB. Hold it to go back to where you started. It is set to channel 12 in the Bus 3 mix; change `MORE_ME` at the top of `server.js`. Moving that level anywhere else, or restarting the deck, makes the current level the new start
- Analyser across the top with the loudest frequency labelled. It starts hidden to give the faders more height: tap **RTA** to show or hide it
- Clip lights: a channel number turns red
- A live level bar on every fader. Channel, Music and Sub bars show the sound before the fader, so they move even when it is down or muted (grey when muted). Main LR shows what is going out
- EQ with HP and LP filters: tap a channel's name
- Tap tempo, or hold the button to type the BPM (shown on the button only)

## Install on an Android tablet

Install [Termux](https://f-droid.org/packages/com.termux/) and run:

```
curl -fsSL https://raw.githubusercontent.com/i4ply/xair18/main/setup.sh | bash
```

Then start it with your mixer's address, which it remembers:

```
deck 192.168.1.50
```

| Command | What it does |
|---|---|
| `deck` | Start the deck and open it in the browser |
| `deck update` | Get the newest version (needs internet) |
| `deck back` | Return to the version before the last update |

### Start Deck button on the home screen

1. Install the Termux:Widget app from the same place as Termux, or Android refuses it: [F-Droid](https://f-droid.org/en/packages/com.termux.widget/) or [GitHub](https://github.com/termux/termux-widget/releases).
2. In Android Settings > Apps > Termux, allow "Display over other apps". Without it, Android 10 and newer won't let the button open the deck.
3. Hold an empty spot on the home screen, choose Widgets, and drag out Termux:Widget. Tap **Start Deck** in it.

If you installed the deck before this button existed, run `deck update` first. Tapping the button while the deck is running just opens the page again.

## Run on a computer

Needs Node.js 18 or newer. In PowerShell:

```
$env:XR18_IP='192.168.1.50'; npm start
```

Open http://localhost:3000. To try it without a mixer, run `npm run mock` in a second terminal and use `127.0.0.1` as the address.

Channel layout, mute groups and mixes are at the top of `server.js`. Channel and mix names come from the mixer when it has them.

## Good to know

- Anyone on the same network can open the deck and move the mixer, so keep the stage network private.
- Not affiliated with Behringer or Mixing Station. Try it at a rehearsal before a show.
- `node_modules` is included on purpose, so the tablet installs with a single download.
