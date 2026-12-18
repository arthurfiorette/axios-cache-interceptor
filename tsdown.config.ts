import path from 'node:path';
import { defineConfig, mergeConfig, type UserConfig } from 'tsdown';
import { analyzer, unstableRolldownAdapter } from 'vite-bundle-analyzer';
import pkg from './package.json' with { type: 'json' };

const banner = `

/*!
 * Axios Cache Interceptor ${pkg.version}
 * (c) 2021-present Arthur Fiorette & Contributors
 * Released under the MIT License.
 */

`.trim();

function buildConfig(overrides: UserConfig) {
  return mergeConfig(
    {
      entry: 'src/index.ts',
      tsconfig: 'tsconfig.build.json',
      clean: true,
      // package.json exports point at .mjs and .d.mts. Without this, the ESM build is emitted
      // as .js and .d.ts, because its platform is not node and the package type is module.
      fixedExtension: true,
      inlineOnly: false, // Suppress bundling warnings for all formats
      format: {
        esm: {
          platform: 'neutral',
          target: ['esnext'],
          sourcemap: true,
          minify: !!process.env.MINIFY,
          skipNodeModulesBundle: true // Don't bundle dependencies
        },
        cjs: {
          platform: 'node',
          target: ['esnext'],
          sourcemap: true,
          minify: !!process.env.MINIFY,
          skipNodeModulesBundle: true // Don't bundle dependencies
        },
        umd: {
          plugins: [!!process.env.BUNDLE && unstableRolldownAdapter(analyzer())],
          platform: 'browser',
          sourcemap: true,
          minify: true, // Always minify UMD
          // Format overrides replace the resolved `deps` object instead of merging it, and the
          // deprecated top-level `noExternal` is ignored here, so the full shape is required.
          // Without this, dependencies stay external and the browser bundle cannot load them.
          deps: {
            alwaysBundle: () => true,
            onlyBundle: false,
            resolveDepSubpath: true,
            dts: {}
          },
          banner,
          globalName: 'AxiosCacheInterceptor',

          // Parse dependencies' source code to tree-shake them more effectively
          resolve: {
            alias: {
              'object-code': path.resolve('./node_modules/object-code/src/index.ts'),
              'http-vary': path.resolve('./node_modules/http-vary/src/index.ts'),
              'cache-parser': path.resolve('./node_modules/cache-parser/src/index.ts'),
              'fast-defer': path.resolve('./node_modules/fast-defer/src/index.ts')
            }
          },

          // Keep previous output file structure
          outputOptions: (options) => {
            const { dir, ...rest } = options;
            return {
              ...rest,
              file: path.join(overrides.outDir ?? '', 'index.bundle.js')
            };
          }
        }
      }
    },
    overrides
  );
}

export default defineConfig([
  // Dev build with __ACI_DEV__=true
  buildConfig({
    outDir: 'dev',
    dts: false,
    define: {
      __ACI_DEV__: 'true'
    }
  }),

  // Dist build with __ACI_DEV__=false and types
  buildConfig({
    outDir: 'dist',
    dts: true,
    define: {
      __ACI_DEV__: 'false'
    }
  })
]);
