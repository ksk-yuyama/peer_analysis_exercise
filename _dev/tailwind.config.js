// Styles.html を作るための設定（Gemini 原本の tailwind.config と同じ中身。フォントだけヒラギノに置き換え）
module.exports = {
  content: [__dirname + '/../index.html', __dirname + '/../Host.html'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Hiragino Kaku Gothic ProN"', '"Hiragino Sans"', '"Noto Sans JP"', 'sans-serif'],
      },
      colors: {
        cream: { 50: '#FDFBF7', 100: '#F8F4EC', 200: '#EFE8DB' }
      }
    }
  }
};
