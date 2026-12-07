{
  lib,
  rustPlatform,
  cargo-tauri,
  pkg-config,
  wrapGAppsHook3,
  openssl,
  webkitgtk_4_1,
  libayatana-appindicator,
  gsettings-desktop-schemas,
  gst_all_1,
}:

rustPlatform.buildRustPackage {
  pname = "bubbles";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./src-tauri
      ./ui
    ];
  };

  cargoLock.lockFile = ./src-tauri/Cargo.lock;
  cargoRoot = "src-tauri";
  buildAndTestSubdir = "src-tauri";

  # The tray icon dlopens appindicator by soname, which isn't on the library path in the store
  postPatch = ''
    substituteInPlace $cargoDepsCopy/libappindicator-sys-*/src/lib.rs \
      --replace-fail "libayatana-appindicator3.so.1" "${libayatana-appindicator}/lib/libayatana-appindicator3.so.1"
  '';

  nativeBuildInputs = [
    cargo-tauri.hook
    pkg-config
    wrapGAppsHook3
  ];

  buildInputs = [
    openssl
    webkitgtk_4_1
    libayatana-appindicator
    gsettings-desktop-schemas
  ]
  # WebKit plays video through GStreamer: iPhone videos are QuickTime (good) with H.264 or HEVC
  # (libav). wrapGAppsHook3 puts these on the plugin path.
  ++ (with gst_all_1; [
    gst-plugins-base
    gst-plugins-good
    gst-plugins-bad
    gst-libav
  ]);

  # Plasma finds the taskbar icon by matching the window's Wayland app_id (set in lib.rs) to the
  # desktop file's name, so the file must be named after it
  postInstall = ''
    mv $out/share/applications/Bubbles.desktop $out/share/applications/app.bubbles.Bubbles.desktop
    substituteInPlace $out/share/applications/app.bubbles.Bubbles.desktop \
      --replace-fail "StartupWMClass=bubbles" "StartupWMClass=app.bubbles.Bubbles"
  '';

  meta = {
    description = "iMessage client for Linux, backed by a BlueBubbles Server";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
    mainProgram = "bubbles";
  };
}
