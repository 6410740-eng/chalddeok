import React, { useState, useEffect, useRef } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, Alert, Linking, Animated } from 'react-native';
import { Audio } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import * as CryptoJS from 'crypto-js';

// TODO: 실제 배포 시에는 보안을 위해 환경변수(.env) 등으로 분리해야 합니다.
const GEMINI_API_KEY = "AIzaSyB5gCT2bu1fcdK-SMVuVYjHHaYxid3_08c";

export default function App() {
    const [recording, setRecording] = useState<Audio.Recording | null>(null);
    const recordingRef = useRef<Audio.Recording | null>(null); // 최신 녹음 객체를 항상 추적 (Stale Closure 방지)

    const [isRecording, setIsRecording] = useState(false);
    const [isProcessing, setIsProcessing] = useState(false);

    // 상태 변수 분리: 쇼핑 키워드 vs 일반 AI 답변
    const [keyword, setKeyword] = useState<string | null>(null);
    const [chatAnswer, setChatAnswer] = useState<string | null>(null);

    const [isStarting, setIsStarting] = useState(false); // 연타 방지 락(Lock)

    // 권한 요청
    useEffect(() => {
        (async () => {
            const { status } = await Audio.requestPermissionsAsync();
            if (status !== 'granted') {
                Alert.alert('마이크 권한 필요', '음성 검색을 위해 마이크 권한을 허용해 주세요.');
            }
        })();
    }, []);

    // 타이머 및 상태 참조용
    const silenceTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const maxDurationTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const hasSpokenRef = React.useRef(false); // 음성이 한 번이라도 입력되었는지 체크

    // Gemini API가 가장 잘 인식하는 오디오 포맷 설정
    const customRecordingOptions: Audio.RecordingOptions = {
        isMeteringEnabled: true,
        android: {
            extension: '.m4a',
            outputFormat: Audio.AndroidOutputFormat.MPEG_4,
            audioEncoder: Audio.AndroidAudioEncoder.AAC,
            sampleRate: 44100,
            numberOfChannels: 1,
            bitRate: 128000,
        },
        ios: {
            extension: '.wav',
            audioQuality: Audio.IOSAudioQuality.HIGH,
            sampleRate: 44100,
            numberOfChannels: 1,
            bitRate: 128000,
            linearPCMBitDepth: 16,
            linearPCMIsBigEndian: false,
            linearPCMIsFloat: false,
        },
        web: {
            mimeType: 'audio/webm',
            bitsPerSecond: 128000,
        },
    };

    const startRecording = async () => {
        if (isRecording || recording) {
            // 이미 녹음 중이면 수동 종료
            if (isRecording) stopRecording();
            return;
        }

        if (isStarting) return; // 이미 시작 준비 중이면 무시
        setIsStarting(true);
        hasSpokenRef.current = false; // 시작 시 초기화

        try {
            setKeyword(null); // 이전 결과 초기화
            setChatAnswer(null); // AI 답변 초기화
            await Audio.setAudioModeAsync({
                allowsRecordingIOS: true,
                playsInSilentModeIOS: true,
            });

            // 기존에 남아있을지 모르는 녹음 객체 완전 클리어
            if (recordingRef.current) {
                try { await recordingRef.current.stopAndUnloadAsync(); } catch (e) { }
            }
            recordingRef.current = null;
            setRecording(null);

            const { recording: newRecording } = await Audio.Recording.createAsync(
                customRecordingOptions
            );

            recordingRef.current = newRecording;
            setRecording(newRecording);
            setIsRecording(true);
            setIsStarting(false);

            // TV 잡음 등 주변 소음이 심해서 침묵 감지가 안 될 경우를 대비한 최대 6초 제한 타이머
            maxDurationTimer.current = setTimeout(() => {
                stopRecording();
            }, 6000);

            // 녹음 상태 모니터링 (침묵 감지 및 볼륨 파동 애니메이션)
            newRecording.setOnRecordingStatusUpdate((status) => {
                if (status.isRecording && typeof status.metering === 'number') {
                    // 1. 음형 파동 애니메이션 (볼륨에 따른 크기 변화)
                    // metering은 보통 -160(매우 작음) ~ 0(가장 큼)
                    let scale = 1;
                    if (status.metering > -45) {
                        // 소리가 커질수록 버튼이 1.0 ~ 1.4배까지 커지도록 계산
                        scale = 1 + (status.metering + 45) / 100;
                    }

                    Animated.spring(pulseAnim, {
                        toValue: scale,
                        friction: 4,
                        tension: 100,
                        useNativeDriver: true,
                    }).start();

                    // 목소리가 입력되었음을 감지 (데시벨이 -35 이상일 때)
                    if (status.metering > -35) {
                        hasSpokenRef.current = true;
                    }

                    // 2. 침묵 감지 (자동 종료 로직)
                    // 한 번이라도 침묵이 깨진 뒤(hasSpokenRef === true)에만 침묵 종료 타이머 작동
                    if (status.metering < -40) {
                        if (hasSpokenRef.current && !silenceTimer.current) {
                            silenceTimer.current = setTimeout(() => {
                                stopRecording();
                            }, 1500); // 1.5초간 침묵 시 완료
                        }
                    } else {
                        if (silenceTimer.current) {
                            clearTimeout(silenceTimer.current);
                            silenceTimer.current = null;
                        }
                    }
                }
            });

        } catch (err) {
            console.error('녹음 시작 실패:', err);
            Alert.alert('오류', '녹음을 시작할 수 없습니다.');
            setIsStarting(false);
        }
    };

    const stopRecording = async () => {
        // 타이머 정리
        if (silenceTimer.current) {
            clearTimeout(silenceTimer.current);
            silenceTimer.current = null;
        }
        if (maxDurationTimer.current) {
            clearTimeout(maxDurationTimer.current);
            maxDurationTimer.current = null;
        }

        const currentRecording = recordingRef.current;
        if (!currentRecording) return;

        // 상태를 즉시 초기화하여 중복 호출 방지 및 현재 객체 캡처
        recordingRef.current = null;
        setRecording(null);
        setIsRecording(false);
        setIsProcessing(true);

        try {
            await currentRecording.stopAndUnloadAsync();

            // 녹음 완료 후 오디오 모드 원래대로 복구 (버그 방지)
            await Audio.setAudioModeAsync({
                allowsRecordingIOS: false,
            });

            const uri = currentRecording.getURI();

            if (uri) {
                await processAudioWithGemini(uri);
            }
        } catch (err) {
            console.error('녹음 종료 실패:', err);
            Alert.alert('오류', '녹음을 정상적으로 마치지 못했습니다.');
            setIsProcessing(false);
        }
    };

    const processAudioWithGemini = async (uri: string) => {
        if (!GEMINI_API_KEY) {
            Alert.alert("API 키 누락", "코드 내의 GEMINI_API_KEY 변수에 발급받은 API 키를 입력해주세요.");
            setIsProcessing(false);
            return;
        }

        try {
            // 1. 오디오 파일을 Base64로 변환
            const base64Audio = await FileSystem.readAsStringAsync(uri, {
                encoding: 'base64',
            });

            // 모바일 환경에 따른 오디오 포맷 동적 추출 및 Mime-Type 매핑
            const ext = uri.split('.').pop()?.toLowerCase();
            let mimeType = 'audio/mp4'; // Android .m4a 
            if (ext) {
                if (ext === 'm4a') mimeType = 'audio/mp4'; // Gemini prefers audio/mp4 for m4a/aac
                else if (ext === 'wav') mimeType = 'audio/wav'; // iOS .wav
                else if (ext === 'webm') mimeType = 'audio/webm';
                else mimeType = `audio/${ext}`;
            }

            // 2. Gemini API로 전송 (Multimodal)
            // 사용자 계정에 무료 할당량이 남아 있는 최신 gemini-2.5-flash 모델로 마이그레이션
            const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;

            const payload = {
                contents: [
                    {
                        parts: [
                            {
                                text: `너는 시골 어르신들을 돕고 말동무가 되어주는 친절하고 살가운 손주(도우미)야.
첨부된 오디오에서 어르신이 하시는 말씀을 듣고, 말씀의 의도가 '물건 검색/구매'인지, 아니면 '일반적인 질문이나 대화(예: 사용법, 날씨, 안부 등)'인지 파악해.

반드시 아래 JSON 형식으로만 대답해. 마크다운 기호(\`\`\`json) 등은 절대 쓰지 마.

만약 물건을 찾으시는 거라면 (type: "shopping"):
{"type": "shopping", "keyword": "쇼핑몰 검색에 쓸 정확한 상품명 딱 1개(예: 갈퀴, 효자손)"}

만약 일반적인 질문이나 대화라면 (type: "chat"):
{"type": "chat", "answer": "어르신이 이해하기 쉽고 다정하게 풀어서 설명하는 답변 내용"}
` },
                            {
                                inline_data: {
                                    mime_type: mimeType,
                                    data: base64Audio
                                }
                            }
                        ]
                    }
                ]
            };

            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const data = await response.json();

            if (data.candidates && data.candidates.length > 0) {
                // 결과에서 줄바꿈/마크다운 등 불순물 제거 후 JSON 파싱
                let rawText = data.candidates[0].content.parts[0].text.trim();
                rawText = rawText.replace(/```json/g, '').replace(/```/g, '').trim();

                try {
                    const parsed = JSON.parse(rawText);
                    if (parsed.type === 'shopping' && parsed.keyword) {
                        setKeyword(parsed.keyword);
                    } else if (parsed.type === 'chat' && parsed.answer) {
                        setChatAnswer(parsed.answer);
                    } else {
                        // 규격과 다른 JSON일 경우 (Fallback)
                        setChatAnswer(rawText);
                    }
                } catch (parseError) {
                    console.error("JSON 파싱 에러:", parseError, rawText);
                    // 혹시라도 JSON이 아닌 일반 문자열로 대답했을 경우 fallback
                    setChatAnswer(rawText);
                }
            } else if (data.error) {
                console.error("Gemini API Error:", JSON.stringify(data.error));
                throw new Error(`AI 분석 오류: ${data.error.message}`);
            } else {
                console.log("알 수 없는 API 응답:", JSON.stringify(data));
                throw new Error('말씀하신 내용을 바탕으로 상품을 찾을 수 없습니다.');
            }
        } catch (err: any) {
            console.error('API 호출 에러:', err);
            Alert.alert(
                '문제가 발생했습니다',
                err.message || '음성 분석 중 네트워크 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.'
            );
        } finally {
            setIsProcessing(false);
        }
    };

    const handleDeepLink = async (shop: string) => {
        if (!keyword) return;

        // 쇼핑몰 딥링크(검색 URL) 생성 로직
        let searchUrl = '';
        let webUrl = '';

        if (shop === 'coupang') {
            // 쿠팡파트너스 API를 통해 동적으로 수익 추적용 단축 URL 생성
            searchUrl = await generateCoupangDeepLink(keyword);
            webUrl = `https://m.coupang.com/nm/search?q=${encodeURIComponent(keyword)}`;
        } else if (shop === 'ali') {
            // 알리익스프레스 어필리에이트 API를 통한 수익 링크 생성
            const aliAffiliateUrl = await generateAliExpressDeepLink(keyword);
            searchUrl = `aliexpress://chromeURL?url=${encodeURIComponent(aliAffiliateUrl)}`;
            webUrl = aliAffiliateUrl;
        } else if (shop === 'temu') {
            searchUrl = `https://www.temu.com/search_result.html?search_key=${encodeURIComponent(keyword)}`;
            webUrl = searchUrl;
        }

        // 링크 실행 시도
        Linking.canOpenURL(searchUrl).then(supported => {
            if (supported) {
                Linking.openURL(searchUrl);
            } else {
                // 앱이 없을 경우 웹 브라우저로 대체 실행하는 처리(fallback)
                if (webUrl) {
                    Linking.openURL(webUrl);
                } else {
                    Linking.openURL(searchUrl);
                }
            }
        }).catch(() => {
            if (webUrl) Linking.openURL(webUrl);
        });
    };

    // 목소리 크기(볼륨)에 연동될 애니메이션 값
    const pulseAnim = useRef(new Animated.Value(1)).current;

    // 녹음이 완전히 종료되면 다시 원래 크기(1)로 복구
    useEffect(() => {
        if (!isRecording) {
            Animated.spring(pulseAnim, {
                toValue: 1,
                useNativeDriver: true,
            }).start();
        }
    }, [isRecording]);

    const generateCoupangDeepLink = async (searchKeyword: string) => {
        try {
            const COUPANG_ACCESS_KEY = "d00edb98-fe87-401c-9ee9-fa1ee939733f";
            const COUPANG_SECRET_KEY = "f98e668e51abeae9ea111be1753271d162764995";
            const method = "POST";
            const urlStr = "https://api-gateway.coupang.com/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink";

            const now = new Date();
            const yy = now.getUTCFullYear().toString().slice(2);
            const MM = String(now.getUTCMonth() + 1).padStart(2, '0');
            const dd = String(now.getUTCDate()).padStart(2, '0');
            const HH = String(now.getUTCHours()).padStart(2, '0');
            const mm = String(now.getUTCMinutes()).padStart(2, '0');
            const ss = String(now.getUTCSeconds()).padStart(2, '0');
            const datetime = `${yy}${MM}${dd}T${HH}${mm}${ss}Z`;

            const path = urlStr.replace("https://api-gateway.coupang.com", "");
            const message = datetime + method + path;

            const signature = CryptoJS.HmacSHA256(message, COUPANG_SECRET_KEY).toString(CryptoJS.enc.Hex);
            const authorization = `CEA algorithm=HmacSHA256, access-key=${COUPANG_ACCESS_KEY}, signed-date=${datetime}, signature=${signature}`;

            const reqBody = {
                coupangUrls: [
                    `https://www.coupang.com/np/search?q=${encodeURIComponent(searchKeyword)}`
                ]
            };

            const res = await fetch(urlStr, {
                method: 'POST',
                headers: {
                    'Authorization': authorization,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(reqBody)
            });

            const data = await res.json();

            if (data && data.rCode === '0' && data.data && data.data.length > 0) {
                // 파트너스 수익 창출용 단축 URL 반환
                return data.data[0].shortenUrl;
            }
        } catch (e) {
            console.error("쿠팡 파트너스 API 연동 에러: ", e);
        }

        // 에러 시 일반 검색 결과로 Fallback (수익 발생 X)
        return `coupang://search?q=${encodeURIComponent(searchKeyword)}`;
    };

    const generateAliExpressDeepLink = async (searchKeyword: string) => {
        try {
            const ALI_APP_KEY = "528178";
            const ALI_APP_SECRET = "NoyiaFl4BXmD4FoBG1GQZpI2euEvJsIa";
            const ALI_TRACKING_ID = "default";

            // 변환할 목적지 URL (알리 글로벌 검색)
            const targetUrl = `https://ko.aliexpress.com/wholesale?SearchText=${encodeURIComponent(searchKeyword)}`;

            // 중국 표준시(UTC+8) 기준 타임스탬프 생성 (알리 API 규격)
            const now = new Date();
            const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
            const beijingTime = new Date(utc + (3600000 * 8));

            const timestamp = beijingTime.getFullYear() + '-' +
                String(beijingTime.getMonth() + 1).padStart(2, '0') + '-' +
                String(beijingTime.getDate()).padStart(2, '0') + ' ' +
                String(beijingTime.getHours()).padStart(2, '0') + ':' +
                String(beijingTime.getMinutes()).padStart(2, '0') + ':' +
                String(beijingTime.getSeconds()).padStart(2, '0');

            const params: Record<string, string> = {
                method: 'aliexpress.affiliate.link.generate',
                app_key: ALI_APP_KEY,
                sign_method: 'sha256',
                timestamp: timestamp,
                format: 'json',
                v: '2.0',
                promotion_link_type: '0',
                source_values: targetUrl,
                tracking_id: ALI_TRACKING_ID
            };

            // 서명 생성을 위한 키 정렬
            const sortedKeys = Object.keys(params).sort();
            let signString = '';
            for (const key of sortedKeys) {
                signString += key + params[key];
            }

            // HMAC-SHA256 해시 및 대문자 변환
            const sign = CryptoJS.HmacSHA256(signString, ALI_APP_SECRET).toString(CryptoJS.enc.Hex).toUpperCase();
            params.sign = sign;

            // URL 쿼리 스트링 조합
            const queryString = Object.keys(params).map(key => `${key}=${encodeURIComponent(params[key])}`).join('&');
            const apiUrl = `https://api-sg.aliexpress.com/sync?${queryString}`;

            const res = await fetch(apiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
            });

            const data = await res.json();

            if (data?.aliexpress_affiliate_link_generate_response?.resp_result?.result?.promoted_links?.promoted_link?.length > 0) {
                // 어필리에이트 수익 창출용 단축 URL 반환 (예: s.click.aliexpress.com/e/...)
                return data.aliexpress_affiliate_link_generate_response.resp_result.result.promoted_links.promoted_link[0].promotion_link;
            }
        } catch (e) {
            console.error("알리 파트너스 API 연동 에러: ", e);
        }

        // 실패 시Fallback
        return `https://ko.aliexpress.com/wholesale?SearchText=${encodeURIComponent(searchKeyword)}`;
    };



    return (
        <View style={styles.container}>
            <Text style={styles.title}>앱을 터치하고{'\n'}필요한 물건을 말씀해 보세요!</Text>

            {/* 꾹 누르기가 아닌 한 번 터치(onPress)로 변경 + Animated.View 랩핑 */}
            <TouchableOpacity
                style={styles.micButtonContainer}
                activeOpacity={0.7}
                onPress={startRecording}
                disabled={isProcessing}
            >
                <Animated.View style={[
                    styles.micButton,
                    isRecording && styles.recordingButton,
                    { transform: [{ scale: pulseAnim }] }
                ]}>
                    <View style={[styles.micInner, isRecording && styles.recordingInner]}>
                        {isProcessing ? (
                            <ActivityIndicator size="large" color="white" />
                        ) : (
                            <View style={styles.micIconPlaceholder} />
                        )}
                    </View>
                </Animated.View>
            </TouchableOpacity>

            <Text style={styles.guideText}>
                {isRecording ? "거짓말 없이 딱 6초까지만 듣습니다!" :
                    isProcessing ? "AI가 상품을 찾는 중입니다..." :
                        "마이크 버튼을 한 번 터치하세요"}
            </Text>

            {/* 1. 분석된 키워드가 있을 경우 쇼핑몰 버튼 표시 */}
            {keyword && !isProcessing && (
                <View style={styles.resultContainer}>
                    <Text style={styles.resultText}>어르신, 이거 찾으세요?</Text>
                    <Text style={styles.keywordHighlight}>"{keyword}"</Text>

                    <TouchableOpacity style={[styles.shopBtn, { backgroundColor: '#FF3F4C' }]} onPress={() => handleDeepLink('coupang')}>
                        <Text style={styles.shopBtnText}>🛒 '쿠팡'에서 {keyword} 보기</Text>
                    </TouchableOpacity>

                    <TouchableOpacity style={[styles.shopBtn, { backgroundColor: '#FF6400' }]} onPress={() => handleDeepLink('ali')}>
                        <Text style={styles.shopBtnText}>🛍️ '알리'에서 {keyword} 보기</Text>
                    </TouchableOpacity>

                    <TouchableOpacity style={[styles.shopBtn, { backgroundColor: '#000000' }]} onPress={() => handleDeepLink('temu')}>
                        <Text style={styles.shopBtnText}>📦 '테무'에서 {keyword} 보기</Text>
                    </TouchableOpacity>
                </View>
            )}

            {/* 2. 일반 질문이나 대화일 경우 AI 손주 답변 표시 */}
            {chatAnswer && !isProcessing && (
                <View style={styles.chatContainer}>
                    <Text style={styles.chatTitle}>👵 어르신을 위한 찰떡 답변</Text>
                    <Text style={styles.chatText}>{chatAnswer}</Text>
                </View>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#F5F7FA',
        alignItems: 'center',
        paddingTop: 80,
        paddingHorizontal: 20,
    },
    title: {
        fontSize: 26,
        fontWeight: 'bold',
        color: '#333',
        textAlign: 'center',
        marginBottom: 40,
        lineHeight: 38,
    },
    micButtonContainer: {
        width: 200,
        height: 200,
        alignItems: 'center',
        justifyContent: 'center',
    },
    micButton: {
        width: 200,
        height: 200,
        borderRadius: 100,
        backgroundColor: '#FFE5E5',
        alignItems: 'center',
        justifyContent: 'center',
        shadowColor: '#FF6B6B',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: 0.3,
        shadowRadius: 20,
        elevation: 8,
    },
    recordingButton: {
        transform: [{ scale: 1.1 }],
        backgroundColor: '#FFD1D1',
    },
    micInner: {
        width: 150,
        height: 150,
        borderRadius: 75,
        backgroundColor: '#FF6B6B',
        alignItems: 'center',
        justifyContent: 'center',
    },
    recordingInner: {
        backgroundColor: '#FF3B3B',
    },
    micIconPlaceholder: {
        width: 30,
        height: 60,
        borderRadius: 15,
        backgroundColor: 'white',
        borderWidth: 2,
        borderColor: 'white',
    },
    guideText: {
        marginTop: 30,
        fontSize: 20,
        color: '#888',
        fontWeight: '500',
    },
    resultContainer: {
        marginTop: 40,
        width: '100%',
        alignItems: 'center',
        padding: 20,
        backgroundColor: 'white',
        borderRadius: 20,
        shadowColor: '#000',
        shadowOpacity: 0.1,
        shadowRadius: 10,
        elevation: 5,
    },
    resultText: {
        fontSize: 20,
        color: '#555',
    },
    keywordHighlight: {
        fontSize: 32,
        fontWeight: 'bold',
        color: '#2C3E50',
        marginVertical: 15,
    },
    shopBtn: {
        width: '100%',
        paddingVertical: 18,
        borderRadius: 12,
        alignItems: 'center',
        marginBottom: 10,
    },
    shopBtnText: {
        color: 'white',
        fontSize: 20,
        fontWeight: 'bold',
    },
    chatContainer: {
        marginTop: 30,
        width: '100%',
        backgroundColor: '#FFFFFF',
        padding: 24,
        borderRadius: 16,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.05,
        shadowRadius: 10,
        elevation: 3,
        borderLeftWidth: 5,
        borderLeftColor: '#4CAF50',
    },
    chatTitle: {
        fontSize: 18,
        fontWeight: 'bold',
        color: '#2E7D32',
        marginBottom: 12,
    },
    chatText: {
        fontSize: 20,
        color: '#333333',
        lineHeight: 32,
        fontWeight: '500',
    }
});
