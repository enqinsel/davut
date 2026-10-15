# Davut Control Center

A single-user, localhost dashboard for a Turkish AI voice assistant. Next.js App Router, TypeScript and Tailwind. Browser Test uses real WebRTC audio and the current OpenAI **GPT-Live API (`gpt-live-1`)**, not the legacy Realtime API.

## Run locally

Requires **Node.js 22.6+** and a current browser with WebRTC. Chrome is recommended for the initial test.

```sh
npm install
cp .env.example .env.local
```

Edit `.env.local` and replace the placeholder with your OpenAI project API key. The project needs `gpt-live-1` access and available billing. Never put the key in a `NEXT_PUBLIC_` variable or client code. `.env.local` is ignored by Git; this application never returns the key to the browser.

```sh
npm run dev
```

Open **http://127.0.0.1:3000**. Use this exact address: on this Mac, `localhost:3000` can resolve through IPv6 to another application. Restart the relevant server after changing credentials or other connection settings in `.env.local`; the phone allowlist refreshes as described below. Both development and production start commands bind to `127.0.0.1`. Keep the server local; it has no multi-user authentication.

## Test a real conversation

1. Connect a Bluetooth headset **with a microphone** to the Mac mini. In macOS **System Settings → Sound**, select it for input and your preferred output. A Mac mini without an attached input cannot run Browser Test.
2. Open the dashboard and use the refresh control in **Ses Ayarları** to allow microphone access and list inputs. Grant permission in the browser and, if required, **Privacy & Security → Microphone** in macOS. Select the headset input. **Davut’un Sesi** offers `marin`, `cedar`, `meridian`, `stone`, and `ripple`. The existing default is `cedar`; no voice is claimed to be best for Turkish. Voice changes apply only to a new session.
3. Enter your name and an initial mission, for example: `Benimle Türkçe sohbet et. Günümün nasıl geçtiğini sor; ardından hafta sonu için sakin bir plan öner.` Leave the phone field empty; if supplied, it must use `+90` followed by ten digits. The default per-call limit is ten minutes and is editable.
4. Click **Tarayıcıda Test Et**. The app exchanges your browser's SDP offer through the local server. Automatic opening waits for `session.started`, an attached remote audio track, and the connected peer/open data channel. It does not wait for the caller to speak, for incoming audio frames, or for `audio.play()` to resolve. Waiting for those could deadlock the first model response. Microphone input remains active during silence. Exactly one `session.instructions.append` requests the opening; duplicate events and reconnection never resend it.
5. Listen for one natural opening that uses the entered name, identifies Davut as an AI assistant, and discloses live transcription and the local text archive. No audio is recorded by the app. The UI distinguishes a ready connection, a requested opening, and received output transcript; none of these proves successful speaker playback. A separate 20-second opening warning reports missing output/readiness without automatically resending a greeting. Speak Turkish, try interrupting, and check that your words and Davut's words appear in separate transcript columns. If autoplay is blocked, click **Davut’un sesini etkinleştir**. Output follows the macOS/browser output selection; the dashboard controls its volume.
6. The default **Konuşma Önerisi** accepts proposed speech or an operator task, such as `Karşı tarafa hangi takımı tuttuğunu sor` or `Şimdi basketboldan konuşmaya başla`. Startup instructions identify these as operator guidance, allow deliberate topic changes, and request natural phrasing without unnecessary interruptions. The existing `session.commentary.append` event and raw content are preserved. **Gizli Talimat** remains available for behavior changes and can interrupt model speech. **Oturuma iletildi** confirms context delivery, **not** execution or playback. Verify the behavior by listening. Guidance can influence or be repeated in speech, so do not send secrets. Commands are sent once, after `session.started`, without automatic retries.
7. Click **Görüşmeyi Bitir**. Local microphone capture and playback stop immediately; the event connection stays open briefly for final transcript fragments, `session.closed`, and final usage. Check that the browser's microphone indicator turns off. If finalization fails, usage is explicitly marked unconfirmed. The completed conversation is archived locally before live state is cleared; each new GPT-Live session starts without prior conversation context.

No key, denied permission, absent/disconnected microphone, model-access errors and connection failures produce setup/error feedback. No session is simulated by the application. Twilio phone calls use the separate server bridge described below and do not use this Mac's microphone. Netgsm is not integrated.

## Twilio ile telefon araması

Telefon entegrasyonu mevcut tarayıcı görüşmesinden bağımsızdır. Mac mini mikrofonu, Bluetooth kulaklık veya tarayıcı mikrofon izni gerekmez. Telefon sesi Twilio ile OpenAI arasındaki sunucu köprüsünden geçer; panel yalnızca kontrol ve canlı metin dökümü için kullanılır. Sunucuları başlatmak arama yapmaz. Gerçek arama yalnızca paneldeki açık onaydan sonra başlar; ilk kurulumda gerçek ücretli arama testi yapılmamıştır.

### Yapılandırma

Mevcut `.env.local` dosyasına aşağıdaki alanları ekleyin; içindeki **OPENAI_API_KEY değerini değiştirmeyin**. Yeni değerleri `.env.example` içinden alabilirsiniz. Gizli değerleri paylaşmayın, terminalde yazdırmayın veya `NEXT_PUBLIC_` değişkeni oluşturmayın.

| Değişken | Girilecek bilgi |
| --- | --- |
| `TWILIO_ACCOUNT_SID` | Twilio Console'daki hesabınızın Account SID değeri. |
| `TWILIO_AUTH_TOKEN` | Aynı hesabın Auth Token değeri. Webhook imzası bu değerle doğrulanır. |
| `TWILIO_PHONE_NUMBER` | Voice enabled Twilio numaranız: `+1XXXXXXXXXX`. |
| `PUBLIC_MEDIA_BASE_URL` | ngrok'un verdiği `https://…` kök adresi. Yol, sorgu veya kullanıcı bilgisi eklemeyin. |
| `TWILIO_ALLOWED_NUMBERS` | Sahibinin önceden izin verdiği test cep telefonları; tam `+905XXXXXXXXX` biçiminde, virgülle ayrılmış liste. Boş liste aramayı engeller. |
| `TWILIO_VOICE_PRICE_PER_MINUTE_USD` | İsteğe bağlı: hesabınızın aranan Türkiye cep telefonu için geçerli USD/dakika arama tarifesi. |
| `TWILIO_MEDIA_PRICE_PER_MINUTE_USD` | İsteğe bağlı: hesabınızın Media Streams USD/dakika tarifesi. |
| `TWILIO_RECORDING_PRICE_PER_MINUTE_USD` | Yalnız eski Twilio kayıt desteği için isteğe bağlı tarife. Yeni yerel kayıtlar bu hizmeti kullanmaz. |

Twilio tarifelerini hesabınızdan doğrulayın; uygulama tarife tahmin etmez. Eksik ücretler sıfır kabul edilmez. OpenAI ve Twilio tahminleri ayrı gösterilir; vergiler, ek ücretler ve numara kirası Twilio tahminine dahil değildir. Twilio tahmini, bildirilen veya henüz doğrulanmamış telefon süresini üst tam dakikaya yuvarlayıp arama ve Media Streams dakika tarifelerinin toplamıyla çarpar; bu ihtiyatlı hesap gerçek tarife yuvarlamasını/faturayı garanti etmez. Kullanımın/son sürenin doğrulanması faturanın doğrulandığı anlamına gelmez. Arşivler, görüşme başlarken alınan tarifeleri ve saklanan tahminleri korur.

### Üç yerel süreç

1. [ngrok'u kurun ve hesabınızla yapılandırın](https://ngrok.com/docs/getting-started). Yalnızca **8787** numaralı ses sunucusunu tünelleyin; panelin **3000** portunu internete açmayın. [ngrok CLI belgesindeki](https://ngrok.com/docs/agent/cli#ngrok-http) incelemeyi kapatma seçeneğiyle çalıştırın:

   ```sh
   ngrok http http://127.0.0.1:8787 --inspect=false
   ```

   Çıkan HTTPS adresini `PUBLIC_MEDIA_BASE_URL` olarak kaydedin. Sabit bir ngrok alan adınız varsa aynı komuta `--url https://alan-adiniz.ngrok.app` ekleyebilirsiniz. Adres değiştiğinde `.env.local` değerini güncelleyin.
2. Ayrı terminalde telefon sunucusunu başlatın:

   ```sh
   npm run phone:server
   ```

   Bu komut `node --env-file=.env.local --import tsx scripts/phone-server.ts` çalıştırır. Ses/webhook sunucusu `127.0.0.1:8787` dinler. Mevcut Next.js geliştirme sunucusuna WebSocket Upgrade desteği eklenmez.
3. Başka terminalde paneli başlatın:

   ```sh
   npm run dev
   ```

   [Davut panelini açın](http://127.0.0.1:3000/). `.env.local` içindeki API anahtarı, Twilio kimlik bilgileri, tünel adresi veya diğer bağlantı ayarlarını değiştirdikten sonra hem telefon sunucusunu hem Next.js sürecini yeniden başlatın. İzin listesi için aşağıdaki yenileme yeterlidir. İlk yapılandırma kontrolü yalnızca yerel hazır olma durumunu inceler; Twilio/OpenAI kimlik bilgilerinin ve model erişiminin gerçekten geçerli olduğunu ücretli istek yapmadan kanıtlamaz.

   **İzin listesi değiştiğinde:** `TWILIO_ALLOWED_NUMBERS` değişikliğini proje kökündeki `.env.local` dosyasına kaydedin. Telefon sunucusu boşta ayarlar okunurken ve yeni arama doğrulanırken yalnızca bu listeyi dosyadan yeniden yükler; yeniden başlatma gerekmez. Panelde numara alanını değiştirmek veya **Telefon ayarlarını yenile** düğmesine basmak güncel listeyi getirir ve arama başlatmaz. Boş panel sürekli sorgu yapmaz. Silinen, boş veya geçersiz izin listesi aramaları engeller; listeden çıkarılan numaralar artık aranamaz. API anahtarı, Twilio kimlik bilgileri veya tünel adresi gibi diğer ayarlar değişirse ilgili sunucuyu yeniden başlatın. Çalışan telefon sunucusu varken izin listesinin kaynağı bu sunucudur; Next.js'in ortamı yalnız sunucuya erişilemeyen, aramaya kapalı yedek yanıtta kullanılır.

### İlk gerçek aramadan önce

- Twilio hesabında Voice ve Türkiye dış arama izinlerini, kullanılacak numarayı ve bakiyeyi doğrulayın. İzin verilen test numarasının sahibinden onay alın; yalnızca bu numarayı `TWILIO_ALLOWED_NUMBERS` listesine ekleyin.
- Üç sürecin çalıştığını ve panelde telefon yapılandırmasının hazır göründüğünü kontrol edin. Mac'i uyanık tutun. Kullanıcı aramayı onaylamadan REST arama isteği gönderilmez.
- Kişi adını, izinli `+90` cep telefonunu, başlangıç görevini ve Davut'un sesini seçin. **Telefonla Ara** seçeneği numara ve **2 dakika** sınırı için açık onay ister. Onay verirseniz Twilio dış araması ücret doğurabilir.
- Önceden bilgilendirme/izin seçimlerinin doğru olduğunu ve açılışın bu seçime uyduğunu doğrulayın; kayıt yalnız önceden açık izinle açılır. İki yönde Türkçe konuşmayı, araya girmeyi, canlı metni ve **Konuşma Önerisi** göndermeyi deneyin. Komutun kabul edilmesi, sözlü olarak uygulandığını kanıtlamaz.
- **Görüşmeyi Bitir** ile telefon hattının gerçekten kapandığını doğrulayın. Görüşme bittiğinde döküm, süreler ve iki ayrı maliyet tahmini **Telefon** türüyle arşive kaydedilir. İlk testte Twilio Console'daki son çağrı durumunu da kontrol edin.

Telefon limiti varsayılan olarak ve bu ilk test sürümünde en fazla **2 dakikadır**. Sunucu zamanlayıcısı ve Twilio çağrısının `timeLimit` alanı sınırı uygular. Tek aktif telefon oturumu ve istek kimliği denetimi çift tıklamayla ikinci aramayı engeller. Toplu arama ve otomatik yeniden arama yoktur. Ses kaydı varsayılan olarak kapalıdır; yalnızca aşağıdaki kayıt seçimi ve önceden alınmış izin onayıyla etkinleşir.

### Panel ile telefonun haberleşmesi

Tarayıcı, aynı kaynaktaki `/api/phone` üzerinden aktif ve görünür telefon görüşmesinde her GET tamamlandıktan **250 ms** sonra güncel durum, transkript, komut onayları ve kullanımı alır. Sağlıklı boş/bitmiş oturumda ve gizli sekmede periyodik sorgu yoktur. Sekme görünür/odaklı olduğunda veya Telefon modu seçildiğinde hemen yenilenir; görünür panelde bağlantı hataları 1 saniye aralıkla tekrar kontrol edilir. Tek GET ve eski yanıt korumaları sürer. Başlatma/bitirme/operatör komutları aynı adrese `POST` edilir. Next.js yalnızca yerel istekleri kabul eder. Next.js ile telefon sunucusu, dosya izinleri `0600` olan yerel Unix soketiyle haberleşir; yönetim komutları ngrok tünelinde yayımlanmaz. Gizli anahtarlar bu iki sunucu sürecinde kalır.

Twilio REST çağrısı, cevaplanınca TwiML `Connect/Stream` açar. Media Streams ile OpenAI GPT-Live WebSocket bağlantısı arasında 8 kHz mu-law ses taşınır. Twilio HTTP webhook'ları ve WebSocket açılışı resmî `X-Twilio-Signature` kontrolünden geçer; beklenen çağrı/akış kimlikleri doğrulanır. Panel durumları ile canlı döküm sunucunun bellekte tuttuğu aynı oturumdan üretilir.

### Panel kapanırsa ve arşiv sınırları

Telefon araması panel kapanınca devam edebilir; sunucu ve Twilio süre sınırı geçerlidir. En güvenilir yöntem, **Görüşmeyi Bitir** ile sonlandırıp arşiv kaydının göründüğünü beklemektir. Son durumun localStorage'a yazılması için panelin açık olması gerekir.

Telefon sunucusu tamamlanan oturumu bellekte en fazla **1 saat** tutar. Aynı sunucu süreci çalışırken paneli aynı tarayıcı/profil ve adreste yeniden açarsanız son oturum alınarak arşivlenebilir. Telefon sunucusunu yeniden başlatmak/kapatmak bellekteki dökümü siler; Mac'in kapanması veya süre dolması nedeniyle kaydedilemeyen döküm geri getirilemez. Bu bir kalıcı sunucu arşivi değildir. Arşiv kaydı doğrulandıktan sonra sunucudaki oturum temizlenir; tarayıcı depolama hatası varsa panel yeni görüşmeyi engelleyip yeniden kayıt/dışa aktarma imkânı sunar. Açık panelde zaten arşivlenen kayıtlar mevcut localStorage yöntemiyle korunur.

### Yerel telefon ses kaydı

Yeni aramalarda **Twilio Call Recording kapalıdır**: Calls API isteğinde `record`, `recordingChannels`, `recordingTrack` veya kayıt callback ayarları gönderilmez; Recordings API ile yeni kayıt oluşturulmaz. Mevcut Twilio Media Streams / GPT-Live ses köprüsü korunur. Eski Twilio kayıtları kendiliğinden silinmez; kayıt kimliği olmayan eski arşivler değişmez.

Telefon modunda **Ses kaydı al** varsayılan olarak kapalıdır. Kayıt için hem kişinin yapay zekâ görüşmesi ve canlı döküm hakkında önceden bilgilendirilip izin verdiğini, hem de **yerel ses kaydı için önceden açık izin aldığınızı** ayrı ayrı doğrulayın. Sunucu iki onayı da denetler; eksikse dosya veya ücretli arama oluşturmaz. Kayıtsız aramada ön bilgilendirme onayı yoksa Davut kısa AI/döküm açıklaması yapıp devam iznini sorar. Önceden bilgilendirilmiş kişide açılış 1–2 sıcak, gündelik cümledir; görev özellikle istemedikçe operatörün adından veya onunla ilişkisinden bahsetmez. Kimliği sorulursa dürüstçe cevap verir. Bu seçimler her yeni görüşmede sıfırlanır; tarayıcı kayıt özelliği eklenmemiştir.

Varsayılan dizin **`~/Documents/Davut/Kayitlar/`**. Her görüşmenin UUID kimliğiyle ayrı bir klasörü olur; ad/telefon numarası dosya adına yazılmaz. Klasör izinleri 0700, dosyalar 0600’dür. `metadata.json` yalnız kimlik/durum bilgilerini, `audio.journal` kurtarma için PCM paketlerini, `audio.wav` iki kanallı kaydı, `audio.mp3` dönüşüm başarılıysa MP3’ü tutar. Metin ve ses localStorage içinde birleştirilmez; localStorage yalnız mevcut yazılı dökümü ve kayıt referansını taşır. Kayıt dizinini koruyun; bir dosyayı Finder’dan taşımak/silmek panelde bulunamamasına yol açabilir.

Gelen Twilio 8 kHz μ-law paketleri **sol kanala (katılımcı)**, Twilio’ya başarıyla gönderilen GPT-Live sesi **sağ kanala (Davut)** yazılır. Gelen timestamp’ler ve yerel monoton saatle sessizlikler/zaman boşlukları yerleştirilir; aynı anda konuşma iki ayrı kanalda korunur. Canlı akış dosya yazmayı/kodlamayı beklemez: ana iş parçacığı yalnız sınırlı bir worker kuyruğuna paket aktarır. Kuyruk/yazma sorunu canlı aramayı yavaşlatmak yerine kaydı hata veya kısmi durumuna taşır. Mevcut model, ses seçimi, VAD ve ağ bölgesi değiştirilmez.

**Davut kanalı, telefonda gerçekten duyulan sesin kesin kopyası değildir.** Çıkış yerel gönderim anı ve gönderilen ses süresinden tahmini oynatma zamanına yerleştirilir. Kapanışta ileriye kuyruklanmış bölüm kırpılır. Mevcut köprüde gönderilmeyen `clear` olayları uydurulmaz; kayıt motoru gerçekten kullanılan bir clear için kuyruk kırpmayı destekler. Ağ/Twilio tamponu ve kesintiler nedeniyle karşı tarafın duyduğu ses yerel kayıttan farklı olabilir. [Twilio media/mark/clear davranışı](https://www.twilio.com/docs/voice/media-streams/websocket-messages).

Kayıt durunca worker güvenli PCM günlüğünden 8 kHz stereo WAV üretir, ardından yerel **FFmpeg** ile stereo MP3’e dönüştürür. FFmpeg bu geliştirme bilgisayarında kurulu (`/opt/homebrew/bin/ffmpeg`); uygulama kurulu Homebrew/yerel FFmpeg’i bulur. Bulunamazsa veya dönüşüm başarısızsa **WAV korunur**, MP3 oluşmuş gibi gösterilmez. MP3 dönüşümü toplam 12 saniyeyle sınırlıdır; telefon ses aktarımı bu işlem için beklemez. Sert süreç kapanışında geçerli günlük paketlerinden kısmi kayıt kurtarılabilir; son yazılmamış/yarım paket veya elektrik kesintisi öncesi disk önbelleği garanti edilemez. Yeniden başlatmada kurtarmalar sırayla yapılır. [FFmpeg belgesi](https://ffmpeg.org/ffmpeg.html).

### Arşivden dinleme, indirme ve silme

Görüşmeyi arşivden açın: oynatıcı, duraklatma, ses seviyesi, ileri/geri sarma, süre, MP3 indirme, **Mac’te Klasörü Aç**, kayıt silme ve yazılı döküm birlikte bulunur. Dönüşüm bitene kadar **Ses kaydı hazırlanıyor** görünür. MP3 oluşmadıysa WAV oynatılabilir/indirilebilir; eksik dosya ve kısmi kayıt açıkça belirtilir. Sol/sağ kanalı kulaklıkla kontrol edin.

İndirme, aynı localhost adresinden `Content-Disposition: attachment` ile Chrome’un normal indirme yöneticisini kullanır. Chrome’un indirme konumu/“her dosyada sor” ayarı geçerlidir. **Otomatik kaydedilen dosya** yukarıdaki kayıt klasöründedir; **indirilen kopya** Chrome’un seçtiği ayrı konumdadır. Uygulamanın Ses Kaydını Sil işlemi yalnız o görüşmenin yönetilen ses/günlük dosyalarını siler; başka konumdaki indirilmiş kopyalara dokunmaz. İndirilmiş bir kopyayı silmek de otomatik kaydı silmez. Yazılı dökümü silmek ses dosyasını silmez.

Karşı taraf kayıt istemediğinde **Ses Kaydını Durdur** düğmesine hemen basın; gerekirse oluşan dosyayı ayrıca onayla silin. Silme sürmekte olan kayıt/dönüşümün bitmesini bekler ve ardından gerçek yerel dosyaları siler. Hata olursa başarı bildirilmez. Davut’un kendi kayıt yönetim aracı yoktur; operatör müdahalesi gerekir. Kaydı durdurma doğrulanamazsa Görüşmeyi Bitir düğmesini kullanın. Yeniden açıldığında dosyalar manifestlerinden bulunur; panel kapalıyken ses kaydı sunucu süreci çalıştığı sürece iki dakika sınırına kadar sürer. Yazılı dökümün kurtarılması hâlâ yukarıdaki localStorage/bellek koşullarına bağlıdır. Metni bulunmayan sesler ayrı listelenir, kişi adı veya transkript tahmin edilmez.

Oynatma/indirme `/api/phone/recordings/media` → 0600 izinli Unix soketi → yerel dosya üzerinden yapılır. Dosya yolu istemciden kabul edilmez; oturum kimliği eşleştirmesi, symlink kontrolü, boyut sınırı ve byte-range sarma desteği vardır. Gizli anahtarlar veya Twilio URL’leri tarayıcıya verilmez. Genel 8787/ngrok portu kayıt dosyalarını ve klasör açma/yönetim komutlarını sunmaz. Bozuk yerel kayıt dizini kayıtsız telefon aramasını kapatmaz; ses kaydı seçilirse kayıt kurulumu hata verir ve arama başlamaz.

**Eski Twilio kayıtları:** `.davut/recordings.json` dosyasını koruyun. Kaydı görüntüleme/indirme ve kullanıcı onayıyla gerçek Twilio silme desteği devam eder; yeni aramalar bu depoyu kullanmaz. Eski kayıtlar için Twilio medya erişiminde HTTP Basic Authentication etkin olmalıdır. Eski kayıt/dakika tahminleri korunur. Yeni yerel kayıt için Twilio Recording oluşturma/saklama tarifesi uygulanmaz; Twilio araması/Media Streams ve OpenAI ücretleri ayrı olarak devam eder. Uygulama toplam faturayı veya yerel disk maliyetini hesapladığını iddia etmez.

**İlk izinli gerçek test:** Bu geliştirmede gerçek arama yapılmadı. Önceden izin veren test kişisiyle iki bilgilendirme/izin kutusunu ve kayıt seçimini açıp aramayı ayrıca onaylayın. Kısa açılışı, iki tarafın ilk sözünü, bir sessizlik aralığını ve kısa üst üste konuşmayı deneyin. Arama bitince Mac klasöründe WAV/MP3’ün oluşmasını, arşivden oynatmayı ve sol kanalda katılımcıyı/sağda Davut’u kontrol edin. Özellikle söz kesildiğinde kaydı gerçekten duyulan sesle karşılaştırın; gecikme/oynatma eşitliği yalnız bu testte değerlendirilebilir. Kayıt durdurmayı, indirmeyi ve açık onayla silmeyi deneyin; indirilen kopyanın yerel silmeden etkilenmediğini kontrol edin. Twilio Console’da yeni çağrı için Recording oluşturulmadığını da doğrulayın.

### Geçici performans tanılaması

[Performans incelemesi ve ölçümlerin anlamı](PERFORMANCE.md). Tanılama varsayılan olarak kapalıdır; model, ses, karakter, polling aralığı ve bölge ayarlarını değiştirmez. Önce mevcut görüşmeyi bitirin ve arşivlendiğini doğrulayın; sonra çalışan telefon sunucusunu kapatıp aynı proje klasöründe başlatın:

```sh
DAVUT_PHONE_DIAGNOSTICS=1 npm run phone:server
```

Bu komut arama başlatmaz. Sonraki, ayrıca onayladığınız görüşme sırasında veya sonrasında ayrı terminalde sayısal özeti okuyabilirsiniz:

```sh
npm run phone:diagnostics
```

Ses, transkript, kişi adı, telefon numarası, kimlik bilgisi veya sağlayıcı oturum kimliği tanılama kaydına girmez. Yalnız sayısal süreler/sayaçlar RAM'de tutulur; dosyaya otomatik yazılmaz. Çıktı özel Unix soketinden okunur; ngrok ve panel API'sinde tanılama adresi yoktur. Son sayısal özet arşiv onayından sonra da okunabilir; yeni aramada değiştirilir, süreç kapanınca silinir. `p95` son 512 örneğe, diğer özetler tüm örneklere dayanır; en fazla 16 mark yanıtı beklenir.

Tanılama açıkken yaklaşık her bir saniyelik gönderilen ses için bir Twilio `mark` eklenir. Ses akışı mark yanıtını beklemez; `clear` gönderilmez. Mark süresi ağ ve Twilio oynatma beklemesini birlikte içerir; saf ağ/model gecikmesi veya kişinin duyma anı değildir. Kapatmak için görüşme yokken sunucuyu normal `npm run phone:server` ile başlatın; `.env.local` içine tanılama değişkeni eklediyseniz onu da kaldırın veya `0` yapın.

Ücretsiz, tamamen sentetik polling karşılaştırması:

```sh
npm run measure:phone-polling
```

Tanılama artık gelen/geçerli/gönderilen/kuyrukta bekleyen/sonlandırmada atılan ses paketlerini, baytlarını, chunk ve tüm Twilio olaylarının sequence sırasını, timestamp sürekliliğini, giriş transkript olaylarını ve operatör komutlarının gönderim/API onayı/hata aşamalarını ayrı sayar. `inputSentFrames` yalnız yerel WebSocket gönderimini; `operatorCommentaryAccepted` bağlamın API tarafından kabulünü gösterir. Modelin konuşmayı anladığını veya öneriyi söylediğini kanıtlamaz. Komutun yerel gönderimi başarısızsa panel artık açık hata gösterir; otomatik tekrar gönderilmez. Sonraki izinli testin kontrol listesi [performans raporundadır](PERFORMANCE.md#sonraki-izinli-gerçek-test).

## Usage and privacy

The panel uses API-reported cumulative seconds and a clearly labeled cost estimate. The built-in rate is **$0.05 per voice minute**, checked on **2026-10-13** against [OpenAI pricing](https://developers.openai.com/api/docs/models/gpt-live-1). The optional `.env.local` rate override is unverified. WebRTC creation incurs 15 seconds of initialization usage, credited against a running session; failed initialization can still be charged. The panel does not invent final charges or automatically retry session creation.

While idle, **Son görüşme** shows the latest archived estimate; a new session starts with **Kullanım verisi bekleniyor**. **Toplam Kullanım** counts unique local archive IDs and sums reported API seconds and saved historical estimates. Active usage is not included until archived. Totals recalculate after saving/deleting and survive reload through the existing archive. Missing usage/cost and unconfirmed final usage are disclosed. Historical records are not repriced using the current tariff. These totals cover only this local archive, not account balance, full OpenAI account usage, or conversations never archived.

The app has no server database, analytics or external authentication. Browser sessions are not recorded. Phone audio recording is optional and consent-gated; new files stay on this Mac. Legacy Twilio recording references remain supported as described above. Completed text transcripts are persisted only in this browser's `localStorage` under `davut.conversation-archive.v1`. Records include a unique local ID, participant, dates, duration, voice, chronological speaker-labeled fragments, reported usage, estimated cost, and ending outcome. Text archives are not uploaded to a server, and archived history is never sent into a new GPT-Live session. Local recording endpoints serve only associated recording metadata and authenticated audio. Audio and current session context are sent to OpenAI; `store: false` is used, and OpenAI's own [data controls](https://developers.openai.com/api/docs/guides/your-data) still apply. Client delegation uses no external tools or additional reasoning model. The browser-call time limit is enforced by the active browser; computer sleep or a suspended page can delay its timers. Phone calls additionally have a server limit and a Twilio `timeLimit`.

**Görüşme Arşivi** opens individual records, exports `.txt`, deletes one record, and clears all records after confirmation. Browser data clearing, a different browser/profile/origin, or private browsing can remove or separate the archive. Keep exported copies for important conversations. Storage writes are verified; errors, corruption, and quota exhaustion are reported without silently clearing the live transcript or evicting older records. Resolve the storage issue and retry, or export the unsaved transcript. The app warns before leaving an active or unsaved conversation; for browser calls, on `pagehide` it also attempts to archive the text already received as an incomplete ending. Phone calls follow the server snapshot behavior documented below. Abrupt browser/process termination or unavailable storage can still prevent saving, and page departure cannot wait for trailing transcript events or final usage. If a participant objects to transcription, end the conversation and delete the resulting local record; the application does not claim to disable the provider's live transcription mid-session.

Archive display and `.txt` export group transcript fragments into readable paragraphs such as `[00:28] Davut:` followed by text. GPT-Live supplies timestamped fragments rather than confirmed conversational turn IDs/completion events, so display grouping uses speaker changes, punctuation, pauses on the session timeline, and paragraph length. It never invents words/spaces or combines different speakers. The original fragments and millisecond timestamps stay intact in the existing v1 archive; viewing or exporting older records does not rewrite them. Live speaker columns continue independently during overlapping speech.

## Checks and architecture

```sh
npm run typecheck
npm run lint
npm test
npm run build
# With the app running and Google Chrome installed:
npm run test:browser
npm run test:browser:phone
npm run test:browser:recording
npm run test:browser:redesign
```

Kayıt tarayıcı testleri sentetik stereo sesi çalışma sırasında FFmpeg ile bellekte üretir. Bu test için yerel FFmpeg kurulmuş olmalıdır; repoda ses dosyası veya gerçek görüşme kaydı bulunmaz.

Arayüz testleri 1440, 768 ve 390 px genişliklerde konuşma akışını, maliyet alanlarını, operatör yönlendirmelerini ve ses oynatıcısını kontrol eder. API istekleri simüle edilir, gerçek arama başlatılmaz; ekran görüntüleri Git dışında tutulan `output/redesign/` klasörüne yazılır.

Browser integration tests use **simulated** media/WebRTC and API events, never a real microphone or API key. Passing them does not verify real Turkish speech, headset behavior, API access or charges; use the manual procedure above.

The production dependency audit was clean at implementation. The development-only ESLint dependency tree has a transitive `braces` advisory; its current upstream dependency remains unpatched. No incompatible forced dependency downgrade was applied.

- `src/lib/live/browser-transport.ts`: browser media, WebRTC, SDP exchange and cleanup.
- `src/lib/live/session-controller.ts`: transport-independent session state, transcripts, commands, acknowledgements, timers and usage. A later SIP sideband can implement the transport boundary.
- `src/app/api/live/session/route.ts`: validated same-origin, loopback-only session creation; the server posts JSON to `POST /v1/live/sessions` with the private key.
- `scripts/phone-server.ts`: ayrı Twilio webhook/Media Streams sunucusu ve yerel yönetim soketi.
- `src/lib/phone/`: telefon oturumları, doğrulama, ses köprüsü ve istemci tipleri.
- `src/app/api/phone/route.ts`: yalnızca localhost ve aynı kaynaktan erişilen panel kontrol arayüzü.
- `src/components/dashboard.tsx`: dashboard and transient form state.
- `src/lib/archive.ts`: validated, versioned browser-local text archive and plain-text export.
- `src/lib/live/transcript-turns.ts`: non-destructive transcript paragraph grouping shared by display and export.

Protocol references: [GPT-Live](https://developers.openai.com/api/docs/guides/live), [WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live), [session events](https://developers.openai.com/api/docs/guides/live-conversations), [SIP](https://developers.openai.com/api/docs/guides/voice-sip?api=live).

Telefon referansları: [Twilio GPT-Live dış arama örneği](https://www.twilio.com/en-us/blog/developers/tutorials/integrations/outbound-calls-openai-gpt-live-1-node), [Media Streams](https://www.twilio.com/docs/voice/media-streams), [WebSocket mesajları](https://www.twilio.com/docs/voice/media-streams/websocket-messages).
