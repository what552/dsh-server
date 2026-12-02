#!/usr/bin/env bash
set -euo pipefail

image=${1:-harness-runtime:0.2.2-rc.5-tools}
worker_uid=$(id -u)
worker_gid=$(id -g)
if [[ $worker_uid == 0 ]]; then
  worker_uid=1000
  worker_gid=1000
fi

# Start fresh each time to exercise only what is baked into the image.
docker run --rm -i --network none --user "$worker_uid:$worker_gid" "$image" bash -se <<'CONTAINER'
set -euo pipefail
cd "$(mktemp -d)"
export XDG_CACHE_HOME="$PWD/cache"
export XDG_CONFIG_HOME="$PWD/config"
mkdir -p "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME"
for tool in python python3 chromium curl jq rg zip unzip; do
  command -v "$tool"
done
chromium --version
dsh --version
python3 -m venv project-venv
project-venv/bin/python -m pip --version

cat > generate.py <<'PYTHON'
from reportlab.pdfgen import canvas

pdf = canvas.Canvas("script.pdf")
pdf.drawString(48, 720, "Python PDF smoke test")
pdf.save()
PYTHON
python generate.py
pdftotext script.pdf script.txt
rg -F 'Python PDF smoke test' script.txt

cat > report.html <<'HTML'
<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<style>body { font-family: "Noto Sans CJK SC", sans-serif }</style>
<h1>中文报告</h1>
</html>
HTML
weasyprint report.html report.pdf
pdftotext report.pdf report.txt
rg -F '中文报告' report.txt
pdffonts report.pdf | rg 'Noto.*CJK.*SC.*yes'
pdfunite script.pdf report.pdf merged.pdf
pdftoppm -f 2 -l 2 -scale-to 240 -singlefile -png merged.pdf thumbnail
test -s thumbnail.png

cat > slides.md <<'MARKDOWN'
## 云端测试

- Python

## 可编辑幻灯片

- Pandoc
MARKDOWN
pandoc slides.md --slide-level=2 -o slides.pptx
unzip -tq slides.pptx
unzip -p slides.pptx ppt/slides/slide1.xml > slide1.xml
rg -oF '云端测试' slide1.xml
soffice "-env:UserInstallation=file://$PWD/office-profile" --headless --convert-to pdf slides.pptx
pdfinfo slides.pdf | rg '^Pages:\s+2$'
echo 'Offline runtime tools passed as a non-root worker'
CONTAINER
