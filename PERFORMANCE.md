# Telefon performans incelemesi

14 Ekim 2026. Kullanıcının bildirdiği 74 saniyelik gerçek görüşmenin gecikme kaydı yok. Bu inceleme kaynak kodu, resmî belgeler ve sentetik testlere dayanır; gerçek çağrının gecikmesini sağlayıcılara sayısal olarak paylaştırmaz. Konuşma arşivi/anahtar değerleri incelenmedi, ücretli istek gönderilmedi.

**Ses anlaşılırlığı ve Konuşma Önerisi güncellemesi:** Kullanıcının yeni gözlemine göre 1–2 saniyelik yanıt gecikmesi kabul edilebilir; asıl araştırma eksik anlaşılma ve önerinin uygulanmamasıdır. Aşağıdaki yeni bölüm bu iki konuyu ele alır. İlk gerçek çağrının nedenini kanıtlayan geçmiş tanılama olmadığı için yazılımda bulunan hata ile o çağrının kök nedeni birbirinden ayrılmıştır.

## Bulgular ve beklenen fayda

| Alan | Doğrulanan durum | Sonuç / küçük sonraki adım |
| --- | --- | --- |
| Ses akışı | Twilio `media.payload` → Node → `session.input_audio.append`; GPT-Live `session.output_audio.delta` → Node → Twilio `media`. Ham 8 kHz μ-law/base64 doğrudan iletiliyor. | Yeniden örnekleme, codec dönüşümü, ses birleştirme veya sürekli akışta yapay bekleme yok. Bu alanı yeniden yazmak için gerekçe bulunmadı. |
| Başlangıç | OpenAI WebSocket/TLS ve oturum kurulumu Twilio `start` sonrasında başlıyor. `session.started` öncesi ses birikiyor, sonra hemen gönderiliyor. | İlk selamlamaya kurulum süresi eklenir; sonraki yanıtlarda tekrar edilmez. Kuyruk yaşı ölçülmeli. Hazır olmadan ses/komut gönderme kuralı korunmalı. |
| Kuyruk sınırı | 256.000 base64 karakter yaklaşık 24 saniyelik sese eşdeğer üst sınır; ayrıca 20 saniyelik başlangıç zaman aşımı var. | Bu dolması beklenen tampon değildir. Birikim mümkünse ölçümde görünür; şimdilik küçültmek çalışan çağrıyı gereksiz kesebilir. |
| Çıkış kuyruğu | `bufferedAmount` yalnız yerel WebSocket birikimini gösterir. | Twilio'nun oynatma kuyruğunu göstermez. Opt-in `mark` ölçümü eklendi. |
| Transkript | Delta anında sunucu durumuna eklenir. Ses gönderimi metin olayını beklemez. | OpenAI'den metnin geç gelişi ile panel beklemesi ayrı ölçülmeli. “Konuşuyor” durumunun transkripte dayanması görünür durumun sesten geç değişmesine yol açabilir. |
| Panel | İlk incelemede her GET sonrasında 700 ms bekleniyordu. | Artık aktif/görünür oturumda 250 ms; sağlıklı boş/bitmiş oturumda ve gizli sekmede periyodik GET yok. Görünürlük/odak dönüşü hemen yeniler; görünür bağlantı hatasında 1 saniyelik kurtarma kontrolü vardır. |
| Kopyalama | Her snapshot tüm oturumu kopyalar; her delta metin uzunluklarını yeniden toplar. | İki dakikalık tek görüşmede ana darboğaz olduğuna dair ölçüm yok. Sayaç ve değişmeyen liste referansı gibi küçük düzenlemeler profilden sonra değerlendirilebilir. |

Transkript paragraf gruplamasındaki 1200/8000 ms eşikleri gerçek bekleme değildir; alınmış parçaları gruplar. Arşiv, aktif konuşmada localStorage'a yazılmaz. 20 saniyelik başlangıç/açılış, 15 saniyelik kapanış ve HTTP zaman aşımları normal yolda beklenen süreler değildir.

## `media`, `mark`, `clear`

Mevcut `media` yönü, biçimi ve akış kimliği doğrulamaları uygun. İnceleme öncesinde `mark` ve `clear` kullanılmıyordu. Tanılama modunda yalnız kendi ürettiğimiz, doğru akıştan gelen mark yanıtları sayılır; bilinmeyen/tekrarlanan mark ölçüme alınmaz. Yaklaşık her 1000 ms **gönderilen ses hacmi** için bir mark gönderilir, yanıt beklenerek ses durdurulmaz.

`clear` normal bir gelen olay değil, uygulamanın Twilio'ya gönderdiği tampon boşaltma komutudur. Otomatik `clear` eklenmedi: sürekli giriş paketleri sessizlik de içerir, transkript ise geç gelebilir. Bu sinyallere dayanarak sesi kesmek heceleri/açılış bildirimini kaybettirebilir. İleride güvenilir bir kesilme tetikleyicisi eklenirse temizlenen mark'lar “çalındı” diye sayılmamalı; Twilio onları ses çalınmadan da geri yollar. [Twilio WebSocket mesajları](https://www.twilio.com/docs/voice/media-streams/websocket-messages)

## Bölge ve ngrok

Kaynak kod açık `region`/`edge` seçmiyor. Anahtar değeri kullanılmadan, aynı yerel ortamı yükleyen SDK yapılandırma kontrolü US1 varsayılanı ve belirtilmemiş edge gösterdi; bu kontrol eski çağrıya ait sağlayıcı kaydı değildir. Kurulu ngrok 3.39.11. ngrok v3 en düşük gecikmeli sağlıklı PoP'a bağlanır; “varsayılan olarak ABD üzerinden gider” varsayımı yapılamaz. [ngrok yönlendirmesi](https://ngrok.com/docs/gateway/domains/global-load-balancer)

Media Streams IE1'i destekler. Türkiye–İrlanda yolu, Türkiye–US1 yolundan daha kısa olabilir; operatör, ngrok ve OpenAI yolu dahil toplam fayda ölçülmemiştir. Outbound işlem bölgesini REST hedefi belirler; yalnız giriş edge'ini veya numaranın inbound yönlendirmesini değiştirmek aynı şey değildir. IE1 denemesi bölgesel kimlik bilgileri ve aynı bölgeden başlatma/sonlandırma gerektirir. Bu görevde bölge değiştirilmedi. [Twilio bölgeleri](https://www.twilio.com/docs/voice/media-streams), [bölgesel outbound çağrı](https://www.twilio.com/docs/global-infrastructure/create-an-outbound-call-via-rest-api-in-a-non-us-twilio-region)

## Ses ve metin ölçümleri birbirinden farklıdır

GPT-Live transkript parçaları düzensiz aralıklarla gelebilir. `start_ms/end_ms` yaklaşık oturum zamanlarıdır; paket geliş zamanı veya tam kelime sınırı değildir. WebSocket çıktı sesinde zaman alanı veya “ses tamamlandı” olayı yoktur. Dolayısıyla ilk ses paketi ilk konuşma/hece anlamına gelmez; sessizlik içerebilir. İlk ses ve ilk metin farkı aynı içeriğin gecikmesi olarak yorumlanmamalı. [OpenAI oturum kılavuzu](https://developers.openai.com/api/docs/guides/live-conversations), [WebSocket ses kılavuzu](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)

Eklenen içeriksiz ölçümler:

- `points`: çağrı isteği, Twilio başlangıcı, OpenAI bağlantı isteği/açılışı, oturum hazır oluşu, ilk ses/metin olayları ve kapanış. Monoton yerel saate göre ofsetlerdir. Örneğin `sessionStarted − liveConnectRequested` kurulum süresidir.
- `preSessionQueueWaitMs` / `preSessionQueueAudioMs`: hazır olmayı bekleyen paketlerin yaşı / birikmiş sesin yaklaşık hacmi. Boyut hesabı base64 uzunluğundan yapılır; ses decode edilmez.
- `inputForwardMs` / `outputForwardMs`: yerel Node gönderim işlemi / çıktı işleyicisi süreleri. WebSocket'e teslim, karşıya ulaşma onayı değildir. İnternet ve model hesaplama süresi bu değerlerden çıkarılamaz.
- `liveSocketBufferedBytes` / `twilioSocketBufferedBytes`: gönderim öncesindeki yerel kuyruk örnekleri. Bütün anların kesin en yükseği veya Twilio oynatma kuyruğu değildir.
- `inputArrivalIntervalMs`, `inputRelativeArrivalDriftMs`, chunk sayaçları: geliş aralığı, ilk paket zamanına göre kayma ve paket numarası boşlukları. Kaynak saat ile Node saati senkron olmadığı için mutlak tek yön gecikme değildir; ağ ile Node planlama etkisini tek başına ayıramaz.
- `markRoundTripMs`: mark gönderimi ile aynı mark yanıtı arasındaki ağ + oynatma beklemesi. İşaretlenmiş önceki sesin süresini de kapsar. Kişinin duyma zamanı/saf RTT değildir. Yanıtsız mark sayısı ayrıca tutulur.
- `inputTranscriptTimelineOffsetMs` / `outputTranscriptTimelineOffsetMs`: metin alındığında `session.started` anından geçen süre ile parçanın `end_ms` farkı. İki zaman çizgisi tam eşleşmediği için negatif olabilir; yaklaşık zaman farkıdır, model gecikmesi değildir.
- Snapshot süreleri, aralıkları ve yeni transkriptlerin en eski/en yeni yaşları: sunucu snapshot'ına kadar beklemeyi gösterir. Tüm snapshot okumaları sayılır; tarayıcı GET süresi ve ekrana çizim dahil değildir. Kesin konuşma bitişi → duyulan cevap ölçümü henüz yoktur.

Tanılamayı açma/okuma/kapatma: [README](README.md#geçici-performans-tanılaması). Veri RAM'de, son görüşme için tutulur; ses/metin/kimlik içermez ve otomatik dosya kaydı yoktur.

## Ücretsiz polling simülasyonu

`npm run measure:phone-polling` gerçek controller'ı, 20 ms sahte GET ve 25 ms'de bir üretilen sentetik parçalarla çalıştırır. Gerçek ağ engellenir. Ölçüm transkript oluşturma → controller abonesine ulaşmadır; DOM çizimi dahil değildir. Zamanlayıcılar nedeniyle küçük sonuç farkları beklenir.

| Aralık | Ortalama | p95 | En yüksek | Eşzamanlı GET |
| --- | ---: | ---: | ---: | ---: |
| 700 ms | 406 ms | 716 ms | 741 ms | 1 |
| 250 ms | 159 ms | 281 ms | 286 ms | 1 |

Bu koşullarda yaklaşık **247 ms ortalama metin görünürlüğü kazanımı** var; ses yanıtında kazanım ölçülmedi/beklenmez. Bu öneri artık uygulanmıştır: aktif/görünür çağrıda 250 ms, görünürlük/odak dönüşünde tek yenileme; mevcut tek GET/revision/POST güvenlikleri korunur. Tekrarlanan `startPolling()` çağrılarının çoğalan döngüler oluşturması da engellendi. SSE/WebSocket panel değişimi veya bölge göçü yapılmadı.

## Gelen ses ve Konuşma Önerisi denetimi

### Ses aktarımı

Twilio `audio/x-mulaw`, 8000 Hz, tek kanal olarak doğrulanır; aynı base64 payload GPT-Live `audio/pcmu`, 8000 Hz oturumuna iletilir. 160 baytlık (20 ms) sentetik paketlerle FIFO, başlangıç kuyruğu ve sessizlik paketlerinin değişmeden gönderildiği sınandı. Kuyruk gönderimi yarıda başarısız olursa gönderilen, başarısız ve kalan/atılan paketler artık ayrı ve çift sayılmadan ölçülür. Kuyruk boşaltma hâlâ başlangıçta toplu gerçekleşir; ritim/VAD/codec değiştirilmedi.

Yeni sayaçların anlamı:

- `inputMediaEvents` tüm gelen media olayları; `inputIgnoredFrames` yanlış akış/iz veya eksik metadata nedeniyle işlenmeyenler; `inputInvalidFrames` hatalı ses yükleri. Önceki görünmeyen reddetme noktaları artık ayrıdır.
- `inputFrames`, `inputBytesReceived`: doğrulanmış giriş. `inputSentFrames`, `inputBytesSent`: yerel WebSocket `send()` çağrısının kabul ettiği giriş. `inputQueuedFrames`, `inputQueueFlushedFrames`, `inputQueueDiscardedFrames`, `inputSendFailedFrames`: kuyruk ve hata ayrımı.
- `inputChunkGaps`, `inputDuplicateChunks`, `inputChunkOutOfOrder`: gözlenen media.chunk boşluğu/tekrarı/sıra bozukluğu. Geç gelen paket bir boşluğu sonradan doldurabilir; bunlar kesin kayıp konuşma sayacı değildir.
- `inputSequenceGaps`, `inputSequenceOutOfOrder`, `missingSequence`: tüm doğru akış olaylarının sıra kontrolü. Araya giren mark/DTMF ses paketi kaybı sayılmaz.
- `inputTimestampGaps`, `inputTimestampOverlaps`, `inputTimestampBacksteps`, `inputMissingTimestamps`: payload baytlarından hesaplanan süreyle kaynak zaman çizgisinin tutarlılığı; ağ tek yön gecikmesi değildir.
- `inputTranscriptEvents`, `inputEmptyTranscriptEvents`, `inputInvalidTranscriptEvents`: geçerli/boş/şemaya uymayan giriş metin olayları. Aynı API event_id tekrarları mevcut deduplikasyonla elenir. Çıkış metni ayrı sayılır.

Hiçbir sıra kontrolü sesi otomatik düşürmez, yeniden sıralamaz veya tekrar göndermez. [OpenAI WebSocket belgesine](https://developers.openai.com/api/docs/guides/voice-websockets?api=live) göre input audio append için API onayı yoktur. Yerel send başarısı, OpenAI'nin paketi aldığını veya kullanıcının tüm sözlerini anladığını kanıtlamaz. Sıfır transkript de tek başına ses kaybını kanıtlamaz; sessizlik, tanıma ve olay gecikmesi ayrılmalıdır.

### Öneri zinciri ve doğrulanan hata

Tarayıcı ve telefon aynı `session.commentary.append` yapısını kullanır: `event_id`, `delegation_id: null`, kırpılmış öneri metni. Telefon yolu: panel controller → `/api/phone` doğrulaması → özel Unix soketi → eşleşen localSessionId → o görüşmenin Live WebSocket'i. API onayı, olay türü ve `client_event_id` birlikte eşleşince kabul edilir. Eski oturum/WebSocket olayları yeni oturumu etkileyemez.

**Doğrulanan ve düzeltilen hata:** Telefon `append()` işlevi `sendLive()` başarısızlığını göz ardı ediyor, komutu pending bırakıp HTTP 200 dönebiliyordu. Tarayıcı aynı durumda hemen hata kaydediyordu. Telefon artık kesin yerel gönderim başarısızlığında komutu error yapar ve HTTP 502 döner; ham sağlayıcı hata metni açığa çıkmaz. Eşleşmeyen ve yinelenen onaylar yanlış kabul veya çift sayaç üretmez. Otomatik tekrar, yeniden arama veya `clear` eklenmedi.

`operatorCommandRequests` yönetim isteğinin manager'a ulaşmasını, `operatorCommandsSent` / `operatorCommentarySent` WebSocket gönderimini, `operatorCommandsAccepted` / `operatorCommentaryAccepted` API onayını gösterir. SessionMismatch/Rejected/Duplicates/SendFailed/ApiErrors/Unconfirmed sayaçları ayrı sebepleri gösterir. Route şemasından geçmeyen veya yerel sokete ulaşamayan istekler manager sayacına girmez; bunlar panel HTTP hatası olarak görünür. `operatorCommandAckWaitMs` onay/hata bekleme süresidir. `operatorCommandSinceLastInputMs`, komut gönderilirken son başarılı ses gönderiminin yaşını ölçer; henüz hiç giriş gönderilmediyse `operatorCommandsWithoutInput` artar.

[OpenAI onay belgesine](https://developers.openai.com/api/docs/guides/live-conversations) göre kabul, bağlamın modele eklenmesiyle ilgilidir; söylenmiş/duyulmuş olma garantisi değildir. Zaman çizgisi durursa onay bekleyebilir. Ses akışının durması iki gözlemi birlikte açıklayabilecek bir olasılıktır; önceki çağrıda yaşandığı doğrulanmadı. Yeni sayaçlar bu olasılığı değerlendirmek içindir. Model/ses/karakter/VAD/bölge ayarları değişmedi.

## Sonraki izinli gerçek test

1. Sunucu güncel kod ve `DAVUT_PHONE_DIAGNOSTICS=1` ile çalışmalı. Bu güncelleme sırasında aktif/arşiv bekleyen oturum olmadığı kontrol edilerek sunucu bu modda yeniden başlatıldı. Bu ayar arama başlatmaz; gerçek arama yine panel onayı gerektirir.
2. Açılıştan sonra kısa, kişisel bilgi içermeyen iki cümle söyleyin. Karşı taraf transkriptini kendi söylediklerinizle, Davut'un yanıtını da anlam açısından ayrı karşılaştırın. Başlangıç sırasında ve Davut sustuktan sonra konuşma farkını gözleyin; kayıt alınmaz.
3. Örneğin `Hafta sonu için bir planın var mı?` önerisini bir kez gönderin. Panelde **gönderildi/onay bekliyor → API onayı** geçişini ve Davut'un soruyu gerçekten yöneltmesini ayrı kontrol edin. Otomatik tekrar yoktur; aynı öneriyi art arda göndermeyin.
4. Görüşme sırasında/sonrasında `npm run phone:diagnostics` ile sayısal özeti okuyun. Sağlıklı aktarımda inputFrames ve inputSentFrames yakın/eşit olmalı; fark varsa kuyruk/başarısız/atılan sayılarıyla açıklanmalıdır. Paketlerin tamamının gönderilmesi semantik anlama garantisi değildir.
5. Öneri gönderim sayısı artmıyorsa panel/HTTP/soket hatasına, gönderim artıp onay artmıyorsa hata/onay bekleme ve giriş sürekliliğine bakın. Onay var ama sözlü uygulama yoksa teknik kabul doğrulanmıştır; model davranışı ayrıca değerlendirilmelidir. Sayaçlar tek başına içerik veya anlama doğrulaması yapmaz.

## Doğrulama

Typecheck, lint, **142 birim testi**, **26 mevcut tarayıcı senaryosu + 10 telefon paneli simülasyonu** ve production build başarılı. Gerçek controller/route/Unix soketi/manager kullanan yeni komut zinciri testinde yalnız Twilio/OpenAI sağlayıcıları taklit edilir. FIFO ve sessizlik, kuyruk hata muhasebesi, doğru aktif oturuma komut, onay türü/kimliği, eski bağlantı olayları, HTTP 502, API reddi, gizlilik, 250 ms görünür/aktif polling, boşta/gizlide durma, hata kurtarma ve mobil görünüm kontrol edildi. Gerçek ücretli arama yapılmadı; önceki konuşmanın eksiksiz anlaşıldığı veya önerinin söylendiği iddia edilmiyor.
