#!/data/data/com.termux/files/usr/bin/bash
# Installs or updates the stage deck in Termux on an Android tablet:
#   curl -fsSL https://raw.githubusercontent.com/i4ply/xair18/main/setup.sh | bash
SOURCE="${DECK_SOURCE:-https://github.com/i4ply/xair18/archive/refs/heads/main.tar.gz}"
main() {
  set -e
  APP="$HOME/stage-deck"
  if command -v node >/dev/null; then
    echo "== 1/3 Node.js is already installed =="
  else
    echo "== 1/3 Installing Node.js (a few minutes) =="
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get -y -o Dpkg::Options::=--force-confold dist-upgrade
    apt-get -y -o Dpkg::Options::=--force-confold install nodejs
  fi

  echo "== 2/3 Downloading the deck =="
  # Unpack beside the current version, and swap only once the new one is complete.
  rm -rf "$APP.new"
  mkdir -p "$APP.new"
  curl -fsSL "$SOURCE" -o "$APP.new/deck.tgz"
  tar -xzf "$APP.new/deck.tgz" -C "$APP.new" --strip-components=1
  rm "$APP.new/deck.tgz"
  node --check "$APP.new/server.js"
  test -s "$APP.new/public/index.html"
  # Keep the mixer address. Early versions had it inside server.js.
  if [ -s "$APP/mixer-ip" ]; then
    cp "$APP/mixer-ip" "$APP.new/mixer-ip"
  elif [ -f "$APP/server.js" ]; then
    sed -n "s/^const XR18_IP .*|| '\([0-9.][0-9.]*\)'.*/\1/p" "$APP/server.js" > "$APP.new/mixer-ip"
  fi
  if [ -d "$APP" ]; then rm -rf "$APP.old"; mv "$APP" "$APP.old"; fi
  mv "$APP.new" "$APP"

  echo "== 3/3 Creating the 'deck' command =="
  cat > "$PREFIX/bin/deck.new" <<'EOF'
#!/data/data/com.termux/files/usr/bin/bash
# deck               start the stage deck
# deck 192.168.1.50  start it with a new mixer address, and remember it
# deck update        get the newest version from GitHub
# deck back          go back to the version before the last update
APP="$HOME/stage-deck"
case "$1" in
  update)
    curl -fsSL https://raw.githubusercontent.com/i4ply/xair18/main/setup.sh -o "$HOME/.deck-setup.sh" \
      || { echo "No internet? The deck you have still works: type  deck"; exit 1; }
    exec bash "$HOME/.deck-setup.sh" ;;
  back)
    [ -d "$APP.old" ] || { echo "There is no earlier version"; exit 1; }
    mv "$APP" "$APP.swap" && mv "$APP.old" "$APP" && mv "$APP.swap" "$APP.old"
    [ -s "$APP.old/mixer-ip" ] && cp "$APP.old/mixer-ip" "$APP/mixer-ip"
    echo "Switched back. Type  deck  to start it."
    exit ;;
esac
cd "$APP" || exit 1
[ -n "$1" ] && echo "$1" > mixer-ip
[ -s mixer-ip ] || { echo "Type  deck  and your mixer's address, for example:  deck 192.168.1.50"; exit 1; }
export XR18_IP="$(cat mixer-ip)"
PAGE=http://localhost:3000

# If this deck is already running, only open the page: a restart would forget that BREAK is on.
# A deck that is stuck, or on an older version or another mixer address, is stopped first.
running() { pgrep -f '^node server\.js$'; }
for pid in $(running); do
  if [ "$(readlink "/proc/$pid/cwd")" = "$(pwd -P)" ] \
    && tr '\0' '\n' < "/proc/$pid/environ" | grep -qxF "XR18_IP=$XR18_IP" \
    && curl -fs -m 3 -o /dev/null "$PAGE"; then
    echo "The deck is already running. Opening it."
    termux-open-url "$PAGE"
    exit
  fi
done
if [ -n "$(running)" ]; then
  echo "Stopping the old deck"
  kill $(running) 2>/dev/null
  for _ in 1 2 3 4 5 6; do [ -z "$(running)" ] && break; sleep 0.5; done
  [ -n "$(running)" ] && { kill -9 $(running) 2>/dev/null; sleep 0.5; }
fi

termux-wake-lock
(sleep 2; termux-open-url "$PAGE") &
exec node server.js
EOF
  chmod +x "$PREFIX/bin/deck.new"
  mv "$PREFIX/bin/deck.new" "$PREFIX/bin/deck"

  # The Termux:Widget app shows the scripts in this folder as home-screen buttons.
  mkdir -p "$HOME/.shortcuts"
  chmod 700 "$HOME/.shortcuts"
  cat > "$HOME/.shortcuts/Start Deck" <<'EOF'
#!/data/data/com.termux/files/usr/bin/bash
export PATH="/data/data/com.termux/files/usr/bin:$PATH"
exec deck
EOF
  chmod 700 "$HOME/.shortcuts/Start Deck"

  echo
  echo "DONE. Type  deck  to start it, or use the Start Deck button in Termux:Widget."
}
main "$@" </dev/null
