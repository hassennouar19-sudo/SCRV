# SCRV v2.14.37 — Android readiness fixes

## Included source fixes

- Customer header company name now follows the selected language (French, English, Arabic, Chinese, Spanish).
- Customer app layout now uses dynamic viewport height, safe-area insets, narrower-phone rules, and horizontal overflow protection.
- Customer GPS request timeout increased to 15 seconds and cached coordinates limited to 30 seconds.

## Important: native Android permissions are configured in the Capacitor wrapper

This ZIP is the SCRV website/backend source. It does not contain the existing Depanini Android wrapper, so native Android permissions cannot be safely patched into that wrapper from this archive alone.

For the new SCRV Customer Capacitor project:

1. Install Capacitor 8 core, CLI, Android and the Geolocation plugin using matching major versions.
2. Add Android permissions to `android/app/src/main/AndroidManifest.xml`, inside `<manifest>` and outside `<application>`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
<uses-permission android:name="android.permission.CAMERA" />
```

3. For native location requests, use `@capacitor/geolocation` and request permission at runtime before calling `getCurrentPosition`. Do not assume manifest declarations alone grant runtime permission.
4. Camera barcode scanning uses `navigator.mediaDevices.getUserMedia`. Test on a physical Android phone over HTTPS. If the WebView does not present a permission prompt, the Android WebChromeClient permission request must be granted for the camera resource; do not automatically grant unrelated resources.
5. Photo/PDF proof uploads use HTML file inputs. Test both choosing an existing photo and taking a new photo. The Android WebView must support the file chooser callback.
6. Run `npx cap sync android` after plugin or manifest changes, then rebuild the APK.

## Screen sizing

The customer page already has a responsive viewport declaration. The added CSS protects against horizontal overflow, supports Android dynamic viewport sizing and safe areas, and improves the header on narrow devices. Long forms and multi-step pages still need vertical scrolling by design; the goal is to remove unnecessary scrolling, not hide content.

## Validation checklist on a real Android phone

- Location permission prompt appears; allow while using the app.
- GPS is enabled and the app can obtain a location fix outdoors.
- Camera scan opens and closes cleanly.
- Proof upload can take a photo and select an existing file.
- Test 360px-wide and shorter-height screens in portrait and landscape.
- Change language across FR / EN / AR / 中文 / ES and confirm the company name changes.
