SMS PANEL - HOSTINGER PAR LAGANE KA TAREEQA
============================================

1) SUBDOMAIN BANAYEIN
   hPanel -> Domains -> Subdomains -> naya subdomain banayein (jaise: sms.xtylishstore.com)
   Hostinger is ke liye ek folder banata hai, jaise: public_html/sms

2) FILES UPLOAD KAREIN
   hPanel -> Files -> File Manager -> subdomain wala folder kholein
   Zip file upload karein -> us par right click -> Extract
   Dhyan rahe: index.html, app.html, .htaccess, api/, lib/ wagera SEEDHA isi folder mein hon
   (kisi andar wale folder mein nahi). Zip khud delete kar dein.

3) DATABASE (zaroori nahi, lekin behtar)
   Bina database ke bhi site chal jayegi (data/ folder mein SQLite file banegi).
   MySQL ke liye: hPanel -> Databases -> MySQL Databases -> naya database + user banayein,
   phir config.php mein 'name', 'user', 'pass' bhar dein.
   (Site chalne ke baad database badla to purana data naye mein nahi jayega, is liye shuru mein hi faisla kar lein.)

4) config.php CHECK KAREIN
   File Manager mein config.php kholein (Edit). API keys aur admin email/password pehle se bhare hain.
   Admin password badalna ho to yahan badlein (pehli dafa site khulne se PEHLE).
   Yeh file kisi ko na dein - is mein aap ki API keys hain.

5) CRON JOB (codes aur refunds ke liye zaroori)
   hPanel -> Advanced -> Cron Jobs -> "Custom" -> har minute (* * * * *)
   Command:
     /usr/bin/php /home/USERNAME/domains/xtylishstore.com/public_html/sms/cron.php
   USERNAME aur folder ka sahi rasta File Manager mein upar likha hota hai.
   (Agar "PHP" wala option ho to sirf rasta daalein: domains/xtylishstore.com/public_html/sms/cron.php)

6) SSL
   hPanel -> Security -> SSL -> subdomain ke liye SSL on karein (free hota hai).

7) KHOLEIN
   https://sms.xtylishstore.com        -> users ka login / register
   https://sms.xtylishstore.com/admin  -> admin panel (config.php wala admin email/password)

8) SMSBOWER WEBHOOK (optional, codes foran aate hain)
   SMSBower profile -> Webhook URL:
     https://sms.xtylishstore.com/api/webhook/smsbower?token=<config.php wala webhook_secret>

Masla aaye to: File Manager -> subdomain folder -> error_log file dekhein.
