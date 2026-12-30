# CI's `nix` job builds this when it, flake.lock, package-lock.json or a
# package.json changes (.github/workflows/ci.yml).
{
  description = "Ordewell's terminal app";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      forAllSystems = f: lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (system: f nixpkgs.legacyPackages.${system});

      # Only what the terminal app is made of: ui, vscode and desktop stay out.
      manifest = lib.importJSON ./package.json // {
        workspaces = [ "packages/core" "packages/web" "packages/cli" ];
      };

      mkOrdewell = pkgs:
        let nodejs = pkgs.nodejs_22;
        in pkgs.buildNpmPackage {
          pname = "ordewell";
          inherit (manifest) version;
          src = ./.;
          inherit nodejs;

          # Reads each package's address and checksum from package-lock.json, so
          # there is no hash here to update when that file changes.
          npmDeps = pkgs.importNpmLock { npmRoot = ./.; package = manifest; };
          npmConfigHook = pkgs.importNpmLock.npmConfigHook;

          nativeBuildInputs = [ pkgs.makeWrapper ];

          postPatch = ''
            cp ${pkgs.writeText "package.json" (builtins.toJSON manifest)} package.json
            chmod u+w package.json
          '';

          buildPhase = ''
            runHook preBuild
            for pkg in core web cli; do npm run build -w packages/$pkg; done
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            npm prune --omit=dev --offline --ignore-scripts
            mkdir -p $out/lib/ordewell
            cp -a node_modules $out/lib/ordewell/
            for pkg in core web cli; do
              dest=$out/lib/ordewell/packages/$pkg
              mkdir -p $dest
              cp -a packages/$pkg/{package.json,dist,LICENSE,NOTICE,AUTHORS.md} $dest/
              # npm puts a dependency here when two packages want different versions of it.
              if [ -d packages/$pkg/node_modules ]; then cp -a packages/$pkg/node_modules $dest/; fi
            done
            cp -a packages/core/{skills,docker} $out/lib/ordewell/packages/core/
            cp packages/cli/THIRD-PARTY-NOTICES.md $out/lib/ordewell/packages/cli/

            # Sourcemaps and type declarations are not needed to run it.
            find $out/lib/ordewell/packages -path '*/node_modules' -prune -o -type f \
              \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' \) -exec rm {} +

            makeWrapper ${lib.getExe nodejs} $out/bin/ordewell \
              --add-flags $out/lib/ordewell/packages/cli/dist/main.js \
              --prefix PATH : ${lib.makeBinPath [ pkgs.bubblewrap ]}

            runHook postInstall
          '';

          # A package that cannot start fails the build.
          doInstallCheck = true;
          installCheckPhase = ''
            HOME=$TMPDIR $out/bin/ordewell --version | grep -qxF ${manifest.version}
          '';

          meta = {
            description = "Turn one goal into an ordered plan of coding-agent tasks, then execute and verify it";
            homepage = "https://ordewell.ai";
            license = lib.licenses.asl20;
            mainProgram = "ordewell";
            platforms = lib.platforms.linux;
          };
        };
    in
    {
      packages = forAllSystems (pkgs: rec {
        ordewell = mkOrdewell pkgs;
        default = ordewell;
      });
    };
}
