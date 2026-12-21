#!/bin/sh
# The identity Waffles.app is signed with. Prints the arguments for codesign.
#
# macOS remembers a permission (Full Disk Access, say) against the app's
# signature. An ad-hoc signature is only the hash of that one build, so every
# update would look like a stranger and lose the permission. A certificate
# gives every build the same identity: "this bundle id, signed by this
# certificate". It doesn't have to be one Apple issued, or one anybody
# trusts; it only has to stay the same. So:
#
#   WAFFLES_SIGN_ID unset   a self-signed certificate made here on first use
#                       and kept, with its key, in $WAFFLES_SIGN_DIR (default
#                       ~/.config/waffles-signing), named "Waffles". BACK THAT
#                       FOLDER UP: lose it and the next build gets a new identity,
#                       which costs every user one more trip to System Settings.
#   WAFFLES_SIGN_ID="-"     ad-hoc (throwaway builds; permissions reset per build)
#   WAFFLES_SIGN_ID="Developer ID Application: … (TEAMID)"
#                       a real Developer ID from the login keychain
#
# Usage: eval "set -- $(sh signing.sh)"; codesign "$@" …
#        sh signing.sh keychain   prints the keychain codesign must be able to
#                                 search for that identity (nothing if none)
#        sh signing.sh requirement  the designated requirement a build signed
#                                 this way has
set -eu
BUNDLE_ID=dev.luqmaan.waffles
SIGN_SLUG=waffles
SIGN_CN=Waffles
ID="${WAFFLES_SIGN_ID:-}"
WANT="${1:-args}"
if [ -n "$ID" ] && [ "$WANT" != args ]; then exit 0; fi
if [ "$ID" = "-" ]; then echo "--sign -"; exit 0; fi
if [ -n "$ID" ]; then echo "--sign '$ID' --options runtime --timestamp"; exit 0; fi

DIR="${WAFFLES_SIGN_DIR:-$HOME/.config/$SIGN_SLUG-signing}"
KC="$DIR/$SIGN_SLUG-signing.keychain-db"
PW="$DIR/keychain-password"
# Apple's own openssl: a newer one (Homebrew) writes a .p12 the keychain can't import.
SSL=/usr/bin/openssl
if [ ! -f "$KC" ] || [ ! -f "$DIR/cert.pem" ]; then
  mkdir -p "$DIR" && chmod 700 "$DIR"
  [ -f "$PW" ] || (umask 077 && $SSL rand -hex 24 > "$PW")
  cat > "$DIR/cert.cnf" <<CNF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$SIGN_CN
O=$SIGN_CN
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
CNF
  if [ ! -f "$DIR/cert.pem" ]; then
    (umask 077 && $SSL req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$DIR/cert.cnf" \
      -keyout "$DIR/key.pem" -out "$DIR/cert.pem" >/dev/null 2>&1)
  fi
  (umask 077 && $SSL pkcs12 -export -inkey "$DIR/key.pem" -in "$DIR/cert.pem" -name "$SIGN_CN" \
    -passout "pass:$(cat "$PW")" -out "$DIR/cert.p12" >/dev/null 2>&1)
  rm -f "$KC"
  security create-keychain -p "$(cat "$PW")" "$KC" >&2
  security set-keychain-settings "$KC" >&2
  security unlock-keychain -p "$(cat "$PW")" "$KC" >&2
  security import "$DIR/cert.p12" -k "$KC" -P "$(cat "$PW")" -T /usr/bin/codesign >&2
  security set-key-partition-list -S apple-tool:,apple: -s -k "$(cat "$PW")" "$KC" >/dev/null 2>&1
  echo "made a signing identity in $DIR (back this folder up)" >&2
fi
security unlock-keychain -p "$(cat "$PW")" "$KC" >&2
if [ "$WANT" = keychain ]; then echo "$KC"; exit 0; fi
# The certificate's SHA-1 names the identity exactly, whatever else has its name.
SHA=$($SSL x509 -in "$DIR/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
if [ "$WANT" = requirement ]; then echo "identifier \"$BUNDLE_ID\" and certificate leaf = H\"$SHA\""; exit 0; fi
echo "--sign $SHA --keychain '$KC'"
