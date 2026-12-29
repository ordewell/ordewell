{
  description = "Ordewell — Nix flake for the desktop app and CLI";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (import nixpkgs { inherit system; }));
      version = (nixpkgs.lib.importJSON ./package.json).version;

      npmDepsFor = pkgs: pkgs.fetchNpmDeps {
        name = "ordewell-${version}-npm-deps";
        src = ./.;
        hash = "sha256-8kYoKkvI0UJHy4eTflY7cGqP+r6SrP44HIEnfCOTyrI=";
        fetcherVersion = 2;
      };

      mkOrdewell = pkgs:
        let
          nodejs = pkgs.nodejs_22;
        in
        pkgs.buildNpmPackage {
          pname = "ordewell";
          inherit version;
          src = ./.;

          inherit nodejs;
          npmDeps = npmDepsFor pkgs;
          npmDepsFetcherVersion = 2;

          nativeBuildInputs = [ pkgs.makeWrapper ];

          buildPhase = ''
            runHook preBuild
            npm run build -w packages/core
            npm run build -w packages/web
            npm run build -w packages/cli
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            mkdir -p $out/lib/ordewell $out/bin

            # Keep npm from installing runtime deps of workspaces this output
            # does not ship (ui, desktop, vscode).
            node -e '
              const fs = require("fs");
              const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
              pkg.workspaces = ["packages/core", "packages/web", "packages/cli"];
              fs.writeFileSync("package.json", JSON.stringify(pkg));
            '
            npm prune --omit=dev --offline

            cp -a node_modules $out/lib/ordewell/
            for pkg in core web cli; do
              dest="$out/lib/ordewell/packages/$pkg"
              mkdir -p "$dest"
              cp -a "packages/$pkg/package.json" "packages/$pkg/dist" "$dest/"
            done
            cp -a packages/core/skills packages/core/docker $out/lib/ordewell/packages/core/

            # Sourcemaps and type declarations are not needed to run the CLI.
            find $out/lib/ordewell/packages -type f \
              \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' \) -delete

            makeWrapper ${nodejs}/bin/node $out/bin/ordewell \
              --add-flags "$out/lib/ordewell/packages/cli/dist/main.js" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.bubblewrap ]}

            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Turn one goal into an ordered plan of coding-agent tasks, then execute and verify it";
            homepage = "https://ordewell.ai";
            license = licenses.asl20;
            mainProgram = "ordewell";
            platforms = platforms.linux;
          };
        };

      mkOrdewellDesktop = pkgs:
        let
          nodejs = pkgs.nodejs_22;
          # Nixpkgs' Electron runtime, patched for NixOS, instead of the
          # binary npm downloads during install.
          electron = pkgs.electron_45;
          electronArchFlag = if pkgs.stdenv.hostPlatform.isAarch64 then "--arm64" else "--x64";
          unpackedDir =
            if pkgs.stdenv.hostPlatform.isAarch64 then "linux-arm64-unpacked" else "linux-unpacked";
        in
        pkgs.buildNpmPackage {
          pname = "ordewell-desktop";
          inherit version;
          src = ./.;

          inherit nodejs;
          npmDeps = npmDepsFor pkgs;
          npmDepsFetcherVersion = 2;

          nativeBuildInputs = [
            pkgs.makeWrapper
            pkgs.copyDesktopItems
          ];

          env = {
            ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
          };

          buildPhase = ''
            runHook preBuild

            npm run build -w packages/core
            npm run build -w packages/ui
            npm run build -w packages/web
            ORDEWELL_DESKTOP_AUTO_UPDATE=off npm run build -w packages/desktop

            # electron-builder uses this unpacked Electron instead of
            # downloading one; its fuses are applied to a copy we do not ship.
            cp -r ${electron.dist} electron-dist
            chmod -R u+w electron-dist
            electronDist="$PWD/electron-dist"

            cd packages/desktop

            # Build node-pty and any other native addon against Electron's
            # headers, not against the build Node.js.
            export npm_config_nodedir=${electron.headers}
            export npm_config_build_from_source=true

            builderCli="$(node -p "require('path').join(require('path').dirname(require.resolve('electron-builder/package.json')), 'cli.js')")"
            # productName keeps app.getName() and the userData folder matching
            # release builds.
            node "$builderCli" --dir ${electronArchFlag} \
              --config electron-builder.yml \
              -c.electronDist="$electronDist" \
              -c.electronVersion=${electron.version} \
              -c.extraMetadata.productName=Ordewell \
              -c.mac.identity=null

            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            mkdir -p $out/share/ordewell-desktop
            cp -r "release/${unpackedDir}/resources" $out/share/ordewell-desktop/

            for size in 16 24 32 48 64 128 256 512 1024; do
              install -Dm644 "build/icons/''${size}x''${size}.png" \
                "$out/share/icons/hicolor/''${size}x''${size}/apps/ordewell-desktop.png"
            done

            makeWrapper ${pkgs.lib.getExe electron} $out/bin/ordewell-desktop \
              --inherit-argv0 \
              --set ELECTRON_FORCE_IS_PACKAGED 1 \
              --add-flags "$out/share/ordewell-desktop/resources/app.asar" \
              --add-flags "\''${NIXOS_OZONE_WL:+\''${WAYLAND_DISPLAY:+--ozone-platform-hint=auto --enable-features=WaylandWindowDecorations --enable-wayland-ime=true --wayland-text-input-version=3}}" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.bubblewrap ]}

            runHook postInstall
          '';

          desktopItems = [
            (pkgs.makeDesktopItem {
              name = "ordewell-desktop";
              desktopName = "Ordewell";
              comment = "Turn one goal into an ordered plan of coding-agent tasks";
              exec = "ordewell-desktop";
              icon = "ordewell-desktop";
              terminal = false;
              categories = [ "Development" ];
              actions = {
                new-window = {
                  name = "New Window";
                  exec = "ordewell-desktop --new-window";
                };
              };
              startupWMClass = "Ordewell";
            })
          ];

          meta = with pkgs.lib; {
            description = "Ordewell desktop app: an Electron client of the local daemon";
            homepage = "https://ordewell.ai";
            license = licenses.asl20;
            mainProgram = "ordewell-desktop";
            platforms = platforms.linux;
          };
        };
    in
    {
      packages = forAllSystems (pkgs:
        let
          ordewell = mkOrdewell pkgs;
          ordewell-desktop = mkOrdewellDesktop pkgs;
        in {
          inherit ordewell ordewell-desktop;
          default = ordewell-desktop;
        });

      apps = forAllSystems (pkgs:
        let system = pkgs.stdenv.hostPlatform.system;
        in {
          default = {
            type = "app";
            program = "${self.packages.${system}.ordewell-desktop}/bin/ordewell-desktop";
          };
          ordewell = {
            type = "app";
            program = "${self.packages.${system}.ordewell}/bin/ordewell";
          };
          ordewell-desktop = {
            type = "app";
            program = "${self.packages.${system}.ordewell-desktop}/bin/ordewell-desktop";
          };
        });

      overlays.default = final: prev: {
        ordewell = mkOrdewell final;
        ordewell-desktop = mkOrdewellDesktop final;
      };

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs_22 ];
        };
      });
    };
}
