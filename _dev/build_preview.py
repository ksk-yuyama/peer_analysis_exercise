"""index.html と Host.html を、ローカルで開ける形にする（モックのシートで本物の Code.js を動かす）
→ _dev/preview.html（参加者。?as=メール で人を替える）と _dev/host.html（進行役）
データは同じブラウザの localStorage で共有するので、タブを分けて複数人で試せる"""
import pathlib
d = pathlib.Path(__file__).resolve().parent.parent
mock = (d / '_dev' / 'gas-mock.js').read_text(encoding='utf-8')
code = ''.join(f"<script>\n{(d / f).read_text(encoding='utf-8')}\n</script>\n" for f in ['Seed.js', 'Code.js'])
for src, out in [('index.html', 'preview.html'), ('Host.html', 'host.html')]:
    html = (d / src).read_text(encoding='utf-8')
    for name in ['Styles', 'Logo']:
        tag = f"<?!= include_('{name}') ?>"
        assert tag in html, name
        html = html.replace(tag, (d / f'{name}.html').read_text(encoding='utf-8'))
    # 本番は doGet の addMetaTag で付く viewport を、プレビューでは手で足す
    html = html.replace('<meta charset="UTF-8" />', '<meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1" />', 1)
    html = html.replace('</head>', code + f'<script>\n{mock}\n</script>\n</head>', 1)
    assert '<?' not in html
    (d / '_dev' / out).write_text(html, encoding='utf-8')
print('ok')
