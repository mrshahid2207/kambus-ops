# Releasing KAMBUS Ops

GitHub builds the app, signed with the KAMBUS key, when you make a tag. The key belongs to you: never put it, or its password, in the repository or in a chat.

## Once: make the key

KAMBUS Ops and the student app use the same key. If you have `kambus-release.jks` already, go on to the next step.

You need a computer with Android Studio (or any Java). The command asks for a password: choose a long one, and use it for everything it asks. Letters and numbers only are the least trouble.

Windows (PowerShell):

```powershell
cd $HOME\Documents
& "C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe" -genkeypair -keystore kambus-release.jks -storetype PKCS12 -alias kambus -keyalg RSA -keysize 4096 -validity 10000
```

Mac:

```bash
cd ~/Documents
"/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/keytool" -genkeypair -keystore kambus-release.jks -storetype PKCS12 -alias kambus -keyalg RSA -keysize 4096 -validity 10000
```

It also asks for a name and organisation. These can be seen by anyone who has the app, so "KAMBUS" is enough.

**Back up `kambus-release.jks` and its password in two safe places**, such as a password manager and a USB drive. If they are lost, phones refuse every later update. If somebody else gets them, they can make apps that pass as yours.

## Once: give the key to GitHub

Copy the key as text. This puts it on the clipboard:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\Documents\kambus-release.jks")) | Set-Clipboard
```

```bash
base64 -i ~/Documents/kambus-release.jks | pbcopy
```

Each of the two repositories, `kambus-ops` and `kambus-rider`, needs its own copy. On GitHub open this repository, then **Settings → Secrets and variables → Actions → New repository secret**, and add two:

| Name | Value |
|---|---|
| `KAMBUS_KEYSTORE_BASE64` | paste the clipboard |
| `KAMBUS_KEYSTORE_PASSWORD` | the password |

GitHub never shows them again, not even to you. Then copy something else, so the key leaves the clipboard.

## Every release

1. On GitHub: **Releases → Draft a new release**.
2. **Choose a tag**: type a new one such as `v1.1.0`, higher each time. Leave **Target** on `main`.
3. **Publish release**. The build starts under **Actions → Release build** and takes about 10 minutes.
4. At the bottom of that page, download `kambus-ops-release`. It is kept for 90 days.

It holds an `.apk` to install by hand and an `.aab` for the Play Store.

A phone with a test version, or an older KAMBUS app signed with another key, must uninstall it once. After that, updates install over each other.

## Play Store

Google signs the app that phones get from the Play Store, by default with a key of its own. An `.apk` installed by hand then cannot be updated from the Store. To let both work, choose to use your own key when you set up **Play App Signing** for the first release.
