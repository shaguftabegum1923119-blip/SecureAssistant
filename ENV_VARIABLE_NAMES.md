# ENV_VARIABLE_NAMES.md - every environment variable the backend code reads

Date: 5 Dec 2026 (AI rows updated 8 Dec 2026). Made by searching the code files for `process.env`, `envInt(` and `os.environ.get(`. No .env file was opened. **Names only. Never write a value in this file.**
"Required" = the server stops at start without it (core.js `REQUIRED_ENV`). "Secret" = treat as a password. If it leaks, change it (see docs/KEY_CHANGE_DAY.md).

## 1. Main server (Render, Node) - required
| Name | Secret | Purpose |
|---|---|---|
| FIREBASE_SERVICE_ACCOUNT_BASE64 | Yes | Firebase admin login (database, auth, push), base64 text. One of this or the next is required. |
| FIREBASE_SERVICE_ACCOUNT | Yes | Same as above, as raw JSON or a path to a .json file. |
| B2_KEY_ID | Yes | Backblaze application key id. |
| B2_KEY | Yes | Backblaze application key (the secret part). |
| B2_APP_KEY | Yes | Older name for B2_KEY; used only if B2_KEY is empty. |
| B2_BUCKET | No | Backblaze bucket name. |
| B2_ENDPOINT | No | Backblaze S3 address (must start with https://). |
| B2_REGION | No | Backblaze region. |
| VAULT_MASTER_SECRET | Yes | Master secret for the per-user file and camera-password encryption. Changing it makes old files unreadable. |
| RAZORPAY_KEY_ID | No (public id) | Razorpay account id for orders and checkout. |
| RAZORPAY_KEY_SECRET | Yes | Razorpay secret for orders, subscriptions and payment checks. |
| RAZORPAY_WEBHOOK_SECRET | Yes | Checks that a Razorpay webhook call is real. |
| CRON_SECRET | Yes | Protects the /api/cron/* routes called by cron-job.org. |
| PYTHON_AI_URL | No | Address of the Python AI service. |
| PYTHON_SECRET | Yes | Shared secret between the Node server and the Python AI service. |
| AGORA_APP_ID | No (sent to app) | Agora project id for live video. |
| AGORA_APP_CERT | Yes | Agora certificate used to sign live-video tokens. |

## 2. Main server - optional (feature is off or a default is used without it)
| Name | Secret | Purpose |
|---|---|---|
| PORT | No | Port to listen on (default 10000; Render sets it). |
| FRONTEND_URL | No | Comma list of web addresses allowed by CORS. |
| ANTHROPIC_API_KEY | Yes | Key for Abdul Wahab and support chat (Anthropic). Without it photos are off; text goes to Gemini only if its key is set. |
| ANTHROPIC_MODEL_SONNET | No | Model name for deep/sensitive questions and deep photo questions (Wahab and, since 5 Dec, support). |
| ANTHROPIC_MODEL_HAIKU | No | Model name for ordinary questions and photos (Wahab and support). |
| ANTHROPIC_MODEL | No | NOT read any more (5 Dec 2026, aiRules.js); was the support "hard" model. |
| ANTHROPIC_MODEL_FAST | No | NOT read any more (5 Dec 2026); was the support "normal" model. |
| GEMINI_API_KEY | Yes | Added 5 Dec 2026 (aiRules.js). Key for Gemini; live-information questions go to Gemini with Google Search ONLY when this is set (since 7 Dec 2026; other questions go to Haiku first). The Gemini Cloud project must have Cloud Billing linked (see docs/BACKEND_CHANGES.md). Never in the app or git. |
| GEMINI_MODEL | No | Gemini model name (default gemini-3.5-flash-lite). |
| WAHAB_DAILY_LIMIT | No | NOT read any more (8 Dec 2026): there is no limit on the number of assistant questions. The limit is the token-cost allowance (AI_POOL_* below). |
| SUPPORT_DAILY_LIMIT | No | NOT read any more (8 Dec 2026): a customer with a plan has no support message limit (the allowance is the limit). |
| FREE_SUPPORT_DAILY_LIMIT | No | Support chat messages per day for a customer WITHOUT a plan (default 5). |
| FREE_FRAMES_DAILY | No | People-counting frames per day without a plan (default 100). Added 5 Dec 2026. |
| AI_COST_CAP_SHARE | No | NOT used for customers with a plan any more (the monthly allowance replaces it). Kept for the old daily cap of customers without a plan. |
| AI_FREE_DAILY_CAP_INR | No | Daily AI cost cap in rupees for a customer without a plan (default 0.5). |
| AI_GLOBAL_DAILY_CAP_INR | No | Daily AI cost cap in rupees for the whole app (default 500); mocked owner alert at 80 percent. |
| AI_USD_INR | No | Rupees per US dollar (default 95, from config/ai_pricing.json). Used to turn dollar prices into rupees. The owner updates it when the rate moves. |
| AI_DAILY_BUDGET_USD | No | Whole-app AI budget per day in US dollars (default 1 from config/ai_pricing.json, for the closed test). At 80 percent Sonnet is switched off; at 100 percent answers pause with a friendly message. |
| AI_MONTHLY_BUDGET_USD | No | Same, per month (default 10). |
| AI_POOL_MONTHLY_SHARE | No | Share of the 30-day plan price that a customer may spend on AI in one month (default 0.25). Claude, Gemini and search all use the same pool. |
| AI_POOL_WEEKLY_SHARE | No | The weekly slice of that pool (default 0.40), so one week cannot use the whole month. |
| AI_SEARCH_MONTHLY_LIMIT | No | Google Search uses per month (default 5000 = the free amount). After it, answers use Haiku without search and say so. |
| AI_SEARCH_DAILY_LIMIT | No | Google Search uses per day (default 1500, Google's own daily cap). |
| OWNER_TELEGRAM_BOT_TOKEN | Yes | Telegram bot for owner alerts and the daily summary. |
| OWNER_TELEGRAM_CHAT_ID | No | Telegram chat that gets those alerts. |
| OWNER_UID | No | Firebase uid of the owner; only this account can use the owner routes. |
| FIREBASE_API_KEY | No (public web key) | Firebase web key put into the /owner and /paytest pages for login. |
| PLAY_SERVICE_ACCOUNT_BASE64 | Yes | Added 5 Dec 2026 (playVerify.js). Google Play Developer API service account JSON, base64. Needed for POST /api/play/verify and the daily Play re-check. The account must be invited in Play Console (Users and permissions) with "View financial data, orders and cancellation survey responses" and "Manage orders and subscriptions". Without it the route answers 503 and nothing is granted. |
| PLAY_SERVICE_ACCOUNT | Yes | Same as above as raw JSON (use one of the two). |
| PLAY_PACKAGE_NAME | No | Android app id for the Play checks (default secure.assistant). |
| REVENUECAT_WEBHOOK_AUTH | Yes | Checks that a RevenueCat (Google Play purchase) webhook call is real. |
| STORAGE_PACK_DAYS | No | Days an extra storage pack lasts (default 30). |
| RECORDING_DELETION | No | Set to `live` to really delete recordings 7 days after a plan ends (after 3 warnings). Unset = count only, nothing deleted. Not a secret. Added 5 Dec 2026 (cron.js). |
| AGORA_DAILY_SESSIONS | No | Live-video sessions per user per day (default 4). |
| AGORA_TOKEN_MINUTES | No | Minutes one live-video token lasts (default 5). |
| EXTRA_LIVE_PRICE_INR | No | Price of an extra live-minutes pack. |
| EXTRA_LIVE_MINUTES | No | Minutes in an extra live-minutes pack. |
| EXTRA_LIVE_DAYS | No | Days an extra live-minutes pack lasts. |
| PYTHON_TIMEOUT_SEC | No | How long to wait for the Python AI service. |
| FACE_MATCH_MIN | No | Lowest face-match score that counts as a match. |
| FACE_CONFIRM_BELOW | No | Below this score the app asks the user to confirm a match. |
| FACE_MAX_PER_USER | No | Most saved faces per user. |
| ATTENDANCE_KEEP_DAYS | No | Days attendance check-ins are kept (default 90). |
| ATTENDANCE_MIN_GAP_MIN | No | Minutes between two check-ins of one person. |
| ATTENDANCE_MAX_PER_HOUR | No | Most check-ins per hour. |
| DVR_HEARTBEATS_PER_HOUR | No | Most DVR bridge heartbeats per hour. |
| DVR_MAX_BRIDGES | No | Most DVR bridges per user. |
| WATCH_MIN_GAP_SEC | No | Seconds between two frames sent to the Watch tools. |
| WATCH_MAX_PER_MIN | No | Most Watch frames per minute. |
| WATCH_MAX_ALERTS_PER_HOUR | No | Most Watch alerts per hour. |
| BAG_ALONE_SECONDS | No | Seconds a bag is alone before the "left bag" alert. |
| BAG_MIN_FRAMES | No | Frames needed before the bag alert. |
| BAG_KEEP_MISSING_SEC | No | Seconds a missing bag is still remembered. |
| BAG_MATCH_DIST | No | Distance used to say two bag boxes are the same bag. |
| LOITER_SECONDS | No | Seconds a person stays before the "loitering" alert. |
| LOITER_MIN_FRAMES | No | Frames needed before the loitering alert. |
| LOITER_RADIUS | No | How far a person may move and still count as staying. |
| PERSON_MATCH_DIST | No | Distance used to say two person boxes are the same person. |
| PERSON_KEEP_MISSING_SEC | No | Seconds a missing person is still remembered. |
| DOWN_SECONDS | No | Seconds a person is down before the "fall" alert. |
| DOWN_MIN_FRAMES | No | Frames needed before the fall alert. |
| DOWN_RATIO | No | Box shape (width to height) that counts as lying down. |
| DOWN_MIN_WIDTH | No | Smallest box width checked for a fall. |
| DOWN_RADIUS | No | How far a fallen person may move and still count. |
| DOWN_KEEP_MISSING_SEC | No | Seconds a missing fallen person is still remembered. |

## 3. Python AI service (Render, secure-assistant-ai/app.py)
| Name | Secret | Purpose |
|---|---|---|
| PYTHON_SECRET | Yes | Same shared secret as on the Node server; calls without it are refused. |
| YOLO_MODEL | No | File name of the person and object detection model. |
| FACE_DET_MODEL | No | File name of the face detection model. |
| FACE_REC_MODEL | No | File name of the face recognition model. |
| PORT | No | Port to listen on. |

## 4. Test scripts only (run on a computer, never needed on Render)
| Name | Secret | Purpose |
|---|---|---|
| BASE_URL | No | Backend address for check-backend.js and run-login-checks.js. |
| BACKEND_URL | No | Backend address for the other test scripts. |
| IDENTITY_URL | No | Firebase sign-in address used by some tests. |
| FIREBASE_WEB_API_KEY | No (public web key) | Firebase web key used to sign in a test user. |
| ID_TOKEN | Yes | A user's login token for check-backend.js. |
| CRON_SECRET | Yes | Lets check-backend.js test the cron routes. |
| TEST_IMAGE | No | Path of a photo for check-backend.js. |
| TEST_EMAIL / TEST_PASSWORD | Yes (password) | Test account for run-login-checks.js. |
| ATT_TEST_EMAIL / ATT_TEST_PASSWORD | Yes (password) | Test account for attendance-test.js. |
| ATT_PHOTO / ATT_OTHER_PHOTO | No | Photo paths for attendance-test.js. |
| WATCH_TEST_EMAIL / WATCH_TEST_PASSWORD | Yes (password) | Test account for watch-test.js. |
| WATCH_PERSON_PHOTO / WATCH_BAG_PHOTO / WATCH_DOWN_PHOTO | No | Photo paths for watch-test.js. |
| WATCH_TEST_INTERVAL_MS | No | Gap between test frames in watch-test.js. |
| SERVER_COST_RS | No | Monthly server cost used by cost-measure.js. |
| SA_AUTH_URL | No | Sign-in address used by dvr-files/dvr-setup.js. |
| SA_ANSWERS | No | Pre-filled answers for automatic tests of dvr-files/dvr-setup.js. |

Notes:
- The search covered top-level .js files, dvr-files/ and secure-assistant-ai/*.py. node_modules was not searched.
- B2_KEY and B2_APP_KEY are two names for the same thing; set only one.
- Model names have defaults in code; set them only to change the model.
