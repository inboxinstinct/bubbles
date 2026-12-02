{
  description = "Bubbles: an iMessage client for Linux, backed by a BlueBubbles Server";

  inputs = {
    # Same channel as the host (~/nixos), so the system build reuses its webkitgtk and friends
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  };

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
    in
    {
      packages.${system}.default = pkgs.callPackage ./package.nix { };

      devShells.${system}.default = pkgs.mkShell {
        inputsFrom = [ self.packages.${system}.default ];
        packages = with pkgs; [
          cargo-tauri
          clippy
          rustfmt
          rust-analyzer
        ];
        # The release build gets these from wrapGAppsHook3 and the package wrapper; `cargo tauri dev`
        # needs them too: the tray icon dlopens appindicator, and GTK's file chooser needs schemas.
        LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [ pkgs.libayatana-appindicator ];
        shellHook = ''
          export XDG_DATA_DIRS="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:$XDG_DATA_DIRS"
        '';
      };
    };
}
