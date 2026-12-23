> **DRAFT for legal review. Not yet in force.** Prepared by engineering to match how the system actually handles data. It must be reviewed by qualified Indian counsel before launch. Items in [square brackets] must be filled in before launch.

# NutriX Privacy Notice

**Version:** 2026-12-24-draft

NutriX ("we") provides a fitness and nutrition app and website. This notice explains what personal data we process, why, and the choices you have, as required by India's Digital Personal Data Protection Act, 2023 and the rules made under it. We are the **Data Fiduciary** for your data.

## 1. Data we collect and why

| Data                                                                                                                                                    | Why we need it                                                                  | Your choice                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Email address, password (stored only as a one-way hash), sign-in provider (Google)                                                                      | To create and secure your account                                               | Required for an account                                                        |
| Date of birth                                                                                                                                           | NutriX is only for adults (18+); also used in calorie calculations              | Required                                                                       |
| Fitness profile: height, weight, goal, activity, workout schedule, equipment, food preferences, allergies, budget, cuisines                             | To personalise workout and diet plans                                           | Required for personalised plans                                                |
| **Health information**: medical conditions, medications (category only), injuries, pregnancy status, readiness answers                                  | To keep recommendations safe for you                                            | **Optional, separate consent.** Without it you get conservative, general plans |
| What you log: workouts and sets, food and water, weight and body measurements, sleep, steps                                                             | To track your progress, streaks, badges and weekly reports                      | Optional; you choose what to log                                               |
| Purchases: plan, amount, status, dates and the payment provider's reference numbers                                                                     | To provide Premium and keep accounting records                                  | Only if you buy Premium                                                        |
| Support requests and feedback you send us                                                                                                               | To help you and improve NutriX                                                  | Optional                                                                       |
| Device and usage data: device type, app version, session times, a keyed hash of your IP address, a push notification token (if you allow notifications) | Security (detecting stolen sessions), troubleshooting, delivering notifications | Required for security; notifications are optional                              |
| Advertising ID (Android app, free plan only)                                                                                                            | To show ads; personalised ads only if you agree in the consent prompt           | Optional; Premium has no ads                                                   |
| Messages to the AI coach (when that feature launches)                                                                                                   | To answer you                                                                   | Optional, separate consent                                                     |

**Progress photos** stay on your phone. They are never uploaded to NutriX, so we cannot see, back up or restore them.

We do **not** collect your contacts or precise location.

## 2. Health information

Health answers are encrypted with a key unique to you before they are stored. They are used only to adjust your plans and safety warnings. They are never used for advertising, never sold, and are not visible to our support staff.

NutriX is a wellness app, not a medical service. It does not diagnose or treat any condition.

## 3. Notifications and messages

Phone notifications (reminders, weekly reports, offers) are off until you turn each kind on, and they respect your quiet hours. Offers are sent only if you opt in to them. You can change this at any time in the app. Messages also appear in the in-app inbox.

## 4. Ads

The free Android app may show ads from Google AdMob on a few screens, never during workouts, onboarding, health questions or privacy settings. Before any ad, you are asked whether ads may be personalised; if you decline, only non-personalised ads are shown. Your health information is never used for ads. Premium has no ads. The website shows no ads.

## 5. Payments

Payments are handled by **Razorpay** (on the website) and **Google Play** (in the Android app). We never see or store your card, UPI or bank details. We receive the plan, amount, status and reference numbers we need to provide Premium and for accounting.

## 6. Who processes your data

We use service providers (Data Processors) under contracts that limit their use of your data:

| Provider                                              | What for                                     | Where                |
| ----------------------------------------------------- | -------------------------------------------- | -------------------- |
| MongoDB Atlas (on AWS)                                | Database                                     | Mumbai, India        |
| [Hosting provider]                                    | Running the NutriX servers                   | [India]              |
| [Email provider]                                      | Sign-in codes and account emails             | [Region]             |
| Razorpay                                              | Website payments                             | India                |
| Google (Play Billing, AdMob)                          | In-app payments and ads                      | May be outside India |
| Expo push service and Google Firebase Cloud Messaging | Delivering phone notifications               | May be outside India |
| AI model provider (only when AI features are enabled) | Answering AI coach messages and plan helpers | May be outside India |
| [Error monitoring provider]                           | Diagnosing crashes and errors                | [Region]             |

When AI features are used, we send only the minimum needed (no name, email or phone number). We do not sell your personal data.

## 7. Cookies on the website

The website uses only the cookies needed to keep you signed in and secure. They cannot be read by scripts and are not used for tracking. It does not use advertising or analytics cookies.

## 8. How long we keep data

- **While your account is active:** your account and the data you log.
- **When you delete your account:** you have 30 days to change your mind by signing in. After that we erase your data. Encrypted health data becomes permanently unreadable when your key is destroyed, including in backups; other data ages out of backups on the backup schedule.
- **What we keep after deletion:** payment and subscription records, without your account id, for as long as tax and accounting law requires ([period to be confirmed by counsel]); a record that the deletion happened, holding only one-way hashes; and records of privacy requests (3 years).
- **Security logs:** kept for 180 days, as Indian cyber-security directions (CERT-In) require.

## 9. Your rights

You can, from the app, the website or by writing to us:

- access a copy of your data and export it (Privacy → Download my data);
- correct or update it;
- withdraw any optional consent at any time (this is as easy as giving it);
- delete your account and data (Privacy → Delete account, or at [WEBSITE]/delete-account without signing in);
- nominate another person to exercise your rights in case of death or incapacity;
- file a grievance with our Grievance Officer and, if it is not resolved, with the Data Protection Board of India.

## 10. Security

Data is encrypted in transit and at rest. Passwords are hashed with argon2id. Staff access to data is limited by role, requires two-step sign-in, hides personal details unless a reason is recorded, and is logged. If a personal data breach affects you, we will inform you and the Data Protection Board as the law requires.

## 11. Children

NutriX is only for people aged 18 or over. We do not knowingly process children's data. If we learn an account belongs to someone under 18, we delete it.

## 12. Contact

- Support: [SUPPORT_EMAIL]
- Grievance Officer: [name, email and postal address]

We will notify you in the app before material changes to this notice take effect.
