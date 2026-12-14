import { MakerZIP } from '@electron-forge/maker-zip';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronChecksums from 'electron/checksums.json' with { type: 'json' };
import appIcon from './assets/app-icons/default.json' with { type: 'json' };

export default {
  packagerConfig: {
    icon: fileURLToPath(new URL(`./assets/app-icons/${appIcon.variant}`, import.meta.url)),
    asar: { unpackDir: join('node_modules', '@napi-rs') },
    download: { cacheRoot: process.env.electron_config_cache, checksums: electronChecksums },
    // Exclude package-manager caches and sidelined installations inside node_modules.
    ignore: /^\/(?:node_modules\/\.[^/]+|\.(?:cache|claude)|demo|docs|out|src|tests|AGENTS\.local\.md|sites\.json|pnpm-lock\.yaml|tsconfig(?:\.main)?\.json|vite\.config\.ts)(?:\/|$)/,
  },
  rebuildConfig: {},
  makers: [new MakerZIP({}, ['win32', 'darwin'])],
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
