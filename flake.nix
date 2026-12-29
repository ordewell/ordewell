{
  description = "Ordewell — Nix flake for the terminal app (CLI/TUI)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (import nixpkgs { inherit system; }));
      version = (nixpkgs.lib.importJSON ./package.json).version;

      mkOrdewell = pkgs:
        let
          nodejs = pkgs.nodejs_22;
        in
        pkgs.buildNpmPackage {
          pname = "ordewell";
          inherit version;
          src = ./.;

          inherit nodejs;
          npmDepsFetcherVersion = 2;
          npmDepsHash = "sha256-8kYoKkvI0UJHy4eTflY7cGqP+r6SrP44HIEnfCOTyrI=";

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
              ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "--prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.bubblewrap ]}"}

            runHook postInstall
          '';

          meta = with pkgs.lib; {
            description = "Turn one goal into an ordered plan of coding-agent tasks, then execute and verify it";
            homepage = "https://ordewell.ai";
            license = licenses.asl20;
            mainProgram = "ordewell";
            platforms = platforms.unix;
          };
        };
    in
    {
      packages = forAllSystems (pkgs:
        let ordewell = mkOrdewell pkgs;
        in {
          inherit ordewell;
          default = ordewell;
        });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.ordewell}/bin/ordewell";
        };
        ordewell = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.ordewell}/bin/ordewell";
        };
      });

      overlays.default = final: prev: {
        ordewell = mkOrdewell final;
      };

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs_22 ];
        };
      });
    };
}
