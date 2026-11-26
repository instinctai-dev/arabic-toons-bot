# arabic-toons-bot

بوت تليجرام لمكتبة [arabic-toons.com](https://www.arabic-toons.com) شغال على **Cloudflare Workers** (مجاني، ٢٤ ساعة، من غير سيرفر).

تصفح أفلام/مسلسلات/كتب/خلفيات/بث مباشر + بحث، كله بأزرار Inline. البوت بيودّي المستخدم على صفحة المشاهدة في الموقع بس — روابط الفيديو موقّعة ومربوطة بـ IP فمفيش إعادة بث.

## المميزات
- تصفح الأقسام بترتيب أحدث/أبجدي + ترقيم صفحات
- صفحة لكل فيلم/مسلسل بصورة وتقييم وقصة وزرار مشاركة
- قائمة حلقات كل مسلسل + تنقل سابق/تالي بين الحلقات
- بث مباشر مع دليل البرامج لايف (بيعرض دلوقتي/اللي بعده) من صفحة القناة
- بحث محلي بيتجاهل الهمزات + استكمال تلقائي من بحث الموقع لو النتايج قليلة
- `/about` و`/stats` و`/refresh` (الأخيرين للمالك بس)

## المتطلبات
- حساب Cloudflare + Worker
- بوت تيليجرام من @BotFather

## الإعداد
| الاسم | النوع | الوصف |
|---|---|---|
| `BOT_TOKEN` | secret | توكن البوت من BotFather |
| `WEBHOOK_SECRET` | secret | كلمة سر عشوائية للتحقق من الـ webhook |
| `CAT` | KV binding | نيم سبيس فيه الكتالوج |
| `OWNER_ID` | var (اختياري) | Telegram ID بتاع المالك لأوامر `/stats` و`/refresh` |

```bash
cp wrangler.toml.example wrangler.toml   # وحط الـ KV namespace id
wrangler kv namespace create arabic-toons-catalog
wrangler secret put BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
python3 tools/upload_kv.py data/catalog.json   # يرفع الكتالوج لـ KV
wrangler deploy
```

وبعدها ظبط الـ webhook:
```bash
curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=https://<worker-url>/hook" \
  -d "secret_token=$WEBHOOK_SECRET" \
  -d 'allowed_updates=["message","callback_query"]'
```

## الكتالوج
الكود بيقرأ الكتالوج من KV (مش مدمج في الكود عشان السرعة). ملف `data/catalog.json` مش في المستودع لحجمه (١١ ميجا) — هو نفس ملف النسخة القديمة من البوت، وبيترفع بـ `tools/upload_kv.py`. لتحديثه لاحقاً: ارفع الملف الجديد بنفس السكريبت وبعدين `/refresh` من البوت.
