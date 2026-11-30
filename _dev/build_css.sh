#!/bin/sh
# index.html で使っている Tailwind のクラスだけを書き出して Styles.html を作る（index.html のクラスを変えたら実行し直す）
# 使うもの：tailwindcss@3.4.17（npx で取得）
set -e
cd "$(dirname "$0")"
T=$(mktemp -d)
printf '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n' > "$T/in.css"
npx -y tailwindcss@3.4.17 -c tailwind.config.js -i "$T/in.css" -o "$T/out.css" --minify
{ echo '<!-- 自動生成（_dev/build_css.sh）。直接直さない -->'; echo '<style>'; cat "$T/out.css"; echo; echo '</style>'; } > ../Styles.html
echo "Styles.html: $(wc -c < ../Styles.html) bytes"
