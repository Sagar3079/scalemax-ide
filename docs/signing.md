# Signing, notarization and in-place updates

ScaleMax IDE builds without any certificate: the Mac app is signed ad hoc and the Windows
installer is unsigned. That works, but the system warns about every download, and on a Mac Update
now can only open the new `.dmg`. When the certificates below are added as GitHub secrets, CI
signs (and on macOS notarizes) every build from `main` and every `v*` tag. Nothing in the
repository changes, and no certificate, key or password is ever committed.

## What to buy

| For | What | Where | Cost (2026, roughly) |
|---|---|---|---|
| macOS | Apple Developer Program membership (organization or individual) | developer.apple.com/programs | US$99 a year |
| macOS | A **Developer ID Application** certificate (made in the membership, not bought separately) | Certificates, Identifiers & Profiles → Certificates → + | included |
| macOS | An **App Store Connect API key** with the Developer role, for notarization | App Store Connect → Users and Access → Integrations → App Store Connect API | included |
| Windows (pick one) | **Azure Trusted Signing**, renamed **Artifact Signing** by Microsoft in 2026 (Microsoft's signing service; needs identity validation, and is offered only in some countries: see the note below) | Azure portal → Artifact Signing accounts (formerly Trusted Signing accounts) | about US$10 a month (Basic) |
| Windows (or) | An OV or EV code-signing certificate as a `.pfx` file from a certificate authority | e.g. DigiCert, Sectigo, SSL.com | US$200–700 a year |

Notes:
- **Where Microsoft's service is offered (checked 2026-11-29).** Public Trust certificates are
  issued to organizations in the USA, Canada, the European Union, the United Kingdom, Australia,
  New Zealand, Japan, South Korea, Singapore, Switzerland, Norway and Israel, and to individual
  developers only in the USA and Canada. A publisher based anywhere else (India, for one) cannot
  pass identity validation, so paying for an account there buys nothing: use a certificate from a
  certificate authority, or ship Windows builds unsigned. The secret names below keep the old
  `AZURE_TRUSTED_SIGNING_*` spelling; the service behind them is the same.
- Since 2023 most certificate authorities issue new OV/EV certificates only on hardware tokens or
  in a cloud HSM, which cannot be exported to a `.pfx` file. If yours can't be, use Azure Trusted
  Signing instead.
- The Developer ID certificate is exported from Keychain Access as a `.p12` file with a password:
  select "Developer ID Application: …" with its private key → File → Export Items.

## GitHub secrets

Add them under the repository's Settings → Secrets and variables → Actions → New repository
secret. Use these exact names; `.github/workflows/ci.yml` passes them to the Build step only, only
on the system that uses them, and never to pull-request runs.

### macOS (all five, or none)

| Secret | Value |
|---|---|
| `MAC_CERTIFICATE_P12` | The exported Developer ID Application `.p12`, base64-encoded (`base64 -i cert.p12 \| pbcopy`). Becomes `CSC_LINK`. |
| `MAC_CERTIFICATE_PASSWORD` | The `.p12` export password. Becomes `CSC_KEY_PASSWORD`. |
| `APPLE_API_KEY_P8` | The full text of the downloaded `AuthKey_XXXXXXXXXX.p8` file, including the `-----BEGIN PRIVATE KEY-----` lines. Becomes `APPLE_API_KEY`; `build/build.cjs` writes it to a private temporary file for notarytool and deletes it after the build. |
| `APPLE_API_KEY_ID` | The key's ID (the `XXXXXXXXXX` in the file name). |
| `APPLE_API_ISSUER` | The Issuer ID shown above the keys list (a UUID). |

A certificate without the three notarization values stops the build with the names that are
missing, so a release is never signed but not notarized.

### Windows: Azure Trusted Signing (all seven, or none)

| Secret | Value |
|---|---|
| `AZURE_TENANT_ID` | Directory (tenant) ID of the app registration that may sign. |
| `AZURE_CLIENT_ID` | Application (client) ID of that app registration. |
| `AZURE_CLIENT_SECRET` | A client secret of that app registration. It needs the "Trusted Signing Certificate Profile Signer" role on the account. |
| `AZURE_TRUSTED_SIGNING_ENDPOINT` | The account's endpoint, e.g. `https://eus.codesigning.azure.net`. |
| `AZURE_TRUSTED_SIGNING_ACCOUNT` | The Trusted Signing account name. |
| `AZURE_TRUSTED_SIGNING_PROFILE` | The certificate profile name. |
| `AZURE_TRUSTED_SIGNING_PUBLISHER` | The publisher name on the certificate (the CN of the validated identity). |

### Windows: a certificate file instead

| Secret | Value |
|---|---|
| `WIN_CERTIFICATE_PFX` | The `.pfx` file, base64-encoded. Becomes `WIN_CSC_LINK`. |
| `WIN_CERTIFICATE_PASSWORD` | Its password. Becomes `WIN_CSC_KEY_PASSWORD`. |

If both Windows sets are present, Azure Trusted Signing is used.

## What the build does

`build/build.cjs` decides from the environment (`signingPlan`, unit-tested in
`test/build-signing.test.cjs`) and prints only which way it signs, never a value:

- **macOS, certificate present** (`CSC_LINK`, or `CSC_NAME` for a certificate already in the
  local keychain): electron-builder signs the app and its helpers with the hardened runtime and
  `build/entitlements.mac.plist`, notarizes it with the API key, and staples the ticket. The
  ad-hoc step in `build/after-pack.cjs` is skipped. The packaged `package.json` records
  `"scalemaxSigning": "developer-id"`.
- **macOS, no certificate**: unchanged from before: `-c.mac.identity=null`, then
  `build/after-pack.cjs` signs ad hoc.
- **Pull-request builds** stay ad hoc even with a certificate in the environment, because
  electron-builder does not sign them.
- **Windows**: Azure Trusted Signing when all seven variables are set, else the certificate file,
  else unsigned (as before).

Local signed build on a Mac with the certificate in the keychain:

```bash
CSC_NAME="Developer ID Application: <Name> (<TEAMID>)" \
APPLE_API_KEY=~/keys/AuthKey_XXXXXXXXXX.p8 APPLE_API_KEY_ID=XXXXXXXXXX APPLE_API_ISSUER=<issuer-uuid> \
npm run build
```

`npm run build` makes the app twice, for Apple silicon (`dist/mac-arm64`) and for Intel
(`dist/mac`). Each is signed and sent to Apple for notarization on its own, so a signed build
waits for two answers.

## Update now on a signed Mac

A build that records `developer-id` installs updates in place: Update now downloads the release's
`ScaleMax-IDE-<version>-<arch>-mac.zip`, checks its size and SHA-256 against GitHub's listing
(as for every download), and hands it to Electron's `autoUpdater` (Squirrel.Mac) through a
loopback server on `127.0.0.1` that serves only that file, behind a random path (`lib/mac-updates.cjs`).
Squirrel.Mac accepts it only if it is signed by the same Developer ID team, installs it when the
app quits, and starts the new version. A release without a `-mac.zip` falls back to its `.dmg`,
and so does a failed in-place install (for example a copy running from a read-only or translocated
location, or an `/Applications` copy the user cannot write to): the `.dmg` is downloaded, checked
the same way and opened, and Update now keeps using the `.dmg` for the rest of that run.
An ad-hoc build keeps opening the `.dmg`.

The first signed release is the turning point: users of ad-hoc builds update to it through the
`.dmg` once; from then on updates install in place. A signed build also has a stable code
identity, so macOS stops treating each update as a new app.

## Minimum systems

Electron 45 requires **macOS 13 Ventura or later** (Electron 44 dropped macOS 12) and 64-bit
Windows 10 or later.
