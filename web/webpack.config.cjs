const webpack = require("webpack");
const fs = require("node:fs");
module.exports = {
  entry: "./app.mjs",
  devtool: false,
  output: { filename: "app.[contenthash].js", clean: true },
  plugins: [
    {
      apply(compiler) {
        compiler.hooks.thisCompilation.tap("DriveUpHTML", (compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: "DriveUpHTML",
              stage: webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
            },
            () => {
              const script = Object.keys(compilation.assets).find((file) =>
                /^app\..+\.js$/.test(file),
              );
              const html = fs
                .readFileSync("index.html", "utf8")
                .replace("/*STYLE*/", () =>
                  fs.readFileSync("style.css", "utf8"),
                )
                .replace(
                  "</body>",
                  '<script defer src="' + script + '"></script></body>',
                );
              compilation.emitAsset(
                "index.html",
                new webpack.sources.RawSource(html),
              );
            },
          );
        });
      },
    },
    new webpack.DefinePlugin({
      PUBLISHER: JSON.stringify({
        apiId: process.env.DRIVEUP_PUBLIC_API_ID || "",
        apiHash: process.env.DRIVEUP_PUBLIC_API_HASH || "",
        clientId: process.env.DRIVEUP_PUBLIC_GOOGLE_CLIENT_ID || "",
      }),
    }),
  ],
  performance: { hints: false },
};
