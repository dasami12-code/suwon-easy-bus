export default async function handler(req, res) {
  const { type, query, x, y, sx, sy, ex, ey, stationId } = req.query;

  try {
    // 0. 프론트엔드에서 사용할 카카오 지도 JS 키 전달
    if (type === 'config') {
      return res.status(200).json({
        kakaoJsKey: process.env.NEXT_PUBLIC_KAKAO_JS_KEY || ''
      });
    }

    // 1. 도로명·지번 주소 → 정확한 위도/경도 변환 (카카오 로컬)
    if (type === 'address') {
      const url = `https://dapi.kakao.com/v2/local/search/address.json?query=${encodeURIComponent(query)}`;
      const r = await fetch(url, {
        headers: { Authorization: `KakaoAK ${process.env.KAKAO_REST_API_KEY}` }
      });
      const data = await r.json();
      return res.status(200).json(data);
    }

    // 1-1. 목적지 장소명/키워드 → 좌표 변환 (예: 수원역, 아주대병원)
    if (type === 'keyword') {
      const url = `https://dapi.kakao.com/v2/local/search/keyword.json?query=${encodeURIComponent(query)}&size=3`;
      const r = await fetch(url, {
        headers: { Authorization: `KakaoAK ${process.env.KAKAO_REST_API_KEY}` }
      });
      const data = await r.json();
      return res.status(200).json(data);
    }

    // 2. 큰 건물·상호(랜드마크)만 검색 (마트, 병원, 은행, 지하철역, 학교) - 각 카테고리 1곳씩 가까운 순 상위 5곳
    if (type === 'landmarks') {
      const categories = ['MT1', 'HP8', 'BK9', 'SW8', 'SC4'];
      const results = [];
      for (const code of categories) {
        const url = `https://dapi.kakao.com/v2/local/search/category.json?category_group_code=${code}&x=${x}&y=${y}&radius=500&size=1&sort=distance`;
        const r = await fetch(url, {
          headers: { Authorization: `KakaoAK ${process.env.KAKAO_REST_API_KEY}` }
        });
        const data = await r.json();
        if (data.documents) {
          results.push(...data.documents);
        }
      }
      results.sort((a, b) => Number(a.distance) - Number(b.distance));
      return res.status(200).json({ documents: results.slice(0, 5) });
    }

    // 3. 주변 버스정류소 조회 (경기데이터드림) - 수원시 전체를 불러와 내 좌표 기준 가까운 순 정렬
    if (type === 'stops') {
      const fetchStationPage = async (pIndex, pSize) => {
        const url = `https://openapi.gg.go.kr/BusStation?KEY=${process.env.GG_DATA_KEY}&Type=json&pSize=${pSize}&pIndex=${pIndex}&SIGUN_NM=${encodeURIComponent('수원시')}`;
        const r = await fetch(url);
        const data = await r.json().catch(() => ({}));
        const head = data?.BusStation?.[0]?.head?.[0] || {};
        const pageRows = data?.BusStation?.[1]?.row || [];
        return { total: Number(head.list_total_count) || 0, rows: pageRows };
      };

      // 1페이지를 1000건으로 먼저 호출하고, list_total_count를 보고 남은 페이지를 동적으로 병렬 조회
      const PAGE_SIZE = 1000;
      let first = await fetchStationPage(1, PAGE_SIZE);
      if (!first.rows.length && !first.total) {
        // pSize=1000이 거부되거나 빈 응답이면 500건으로 재시도
        first = await fetchStationPage(1, 500);
      }

      let rows = first.rows.slice();
      const total = first.total || rows.length;
      let pagesFetched = 1;
      if (rows.length > 0 && total > rows.length) {
        // API가 실제로 돌려준 1페이지 건수를 페이지 크기로 삼아 추가 페이지 수 계산
        const pageSize = Math.min(PAGE_SIZE, rows.length) || PAGE_SIZE;
        const totalPages = Math.ceil(total / pageSize);
        const rest = [];
        for (let pIndex = 2; pIndex <= totalPages; pIndex++) {
          rest.push(fetchStationPage(pIndex, pageSize));
        }
        const pages = await Promise.all(rest);
        for (const page of pages) rows.push(...page.rows);
        pagesFetched += rest.length;
      }

      // 중복 STATION_ID 제거
      const seen = new Set();
      const uniqueRows = [];
      rows.forEach((st, i) => {
        if (!st) return;
        const key = st.STATION_ID != null ? String(st.STATION_ID) : `__row_${i}`;
        if (seen.has(key)) return;
        seen.add(key);
        uniqueRows.push(st);
      });

      // 3-1. v13: 정류장 이름(query)으로 수원시 전체 정류소(1,516곳)에서 stationId 찾기
      //      좌표(x,y)가 함께 있으면 가까운 순, 없으면 이름이 정확히 같은 곳을 먼저 정렬 (최대 10곳)
      if (query && String(query).trim()) {
        const normStopName = s => String(s || '').toLowerCase().replace(/[\s().]/g, '');
        const qNorm = normStopName(query);
        if (qNorm) {
          const hasCoord = !!(x && y && isFinite(Number(x)) && isFinite(Number(y)));
          const lat1 = Number(y);
          const lon1 = Number(x);
          const toRad = d => (d * Math.PI) / 180;
          const calcDist = (lat2, lon2) => {
            const R = 6371000;
            const dLat = toRad(lat2 - lat1);
            const dLon = toRad(lon2 - lon1);
            const a =
              Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
            return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
          };

          const matched = uniqueRows
            .filter(st => st && st.STATION_ID != null)
            .map(st => {
              const n = normStopName(st.STATION_NM_INFO);
              if (!n) return null;
              const exact = n === qNorm;
              const contains = !exact && (n.includes(qNorm) || (n.length >= 2 && qNorm.includes(n)));
              if (!exact && !contains) return null;
              const lat = Number(st.WGS84_LAT);
              const lng = Number(st.WGS84_LOGT);
              const hasLatLng = !!(st.WGS84_LAT && st.WGS84_LOGT && isFinite(lat) && isFinite(lng));
              const distance = hasCoord && hasLatLng ? calcDist(lat, lng) : null;
              return {
                name: st.STATION_NM_INFO,
                stationId: st.STATION_ID,
                mobileNo: st.MOBILE_NO_INFO || '',
                lat: hasLatLng ? lat : null,
                lng: hasLatLng ? lng : null,
                distance,
                crossRoad: distance != null ? distance >= 150 : false,
                exact
              };
            })
            .filter(Boolean);

          if (hasCoord) {
            matched.sort((a, b) => {
              const da = a.distance == null ? Number.MAX_SAFE_INTEGER : a.distance;
              const db = b.distance == null ? Number.MAX_SAFE_INTEGER : b.distance;
              return da - db;
            });
          } else {
            matched.sort((a, b) => Number(b.exact) - Number(a.exact));
          }

          const stops = matched.slice(0, 10).map(({ exact, ...rest }) => rest);
          return res.status(200).json({ stops, totalStops: total, fetchedStops: uniqueRows.length, pagesFetched });
        }
      }

      if (x && y) {
        const lat1 = Number(y);
        const lon1 = Number(x);
        const toRad = d => (d * Math.PI) / 180;
        const calcDist = (lat2, lon2) => {
          const R = 6371000;
          const dLat = toRad(lat2 - lat1);
          const dLon = toRad(lon2 - lon1);
          const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
          return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
        };

        const nearby = uniqueRows
          .filter(st => st.WGS84_LAT && st.WGS84_LOGT)
          .map(st => {
            const distance = calcDist(Number(st.WGS84_LAT), Number(st.WGS84_LOGT));
            return {
              name: st.STATION_NM_INFO,
              stationId: st.STATION_ID,
              mobileNo: st.MOBILE_NO_INFO || '',
              lat: Number(st.WGS84_LAT),
              lng: Number(st.WGS84_LOGT),
              distance,
              crossRoad: distance >= 150
            };
          })
          .sort((a, b) => a.distance - b.distance)
          .slice(0, 6);

        return res.status(200).json({ stops: nearby, totalStops: total, fetchedStops: uniqueRows.length, pagesFetched });
      }

      return res.status(200).json({ stops: uniqueRows.slice(0, 20), totalStops: total, fetchedStops: uniqueRows.length, pagesFetched });
    }

    // 4. 실시간 버스 도착정보 조회 (공공데이터포털 v2 JSON)
    if (type === 'arrival') {
      if (!stationId) {
        return res.status(400).json({ error: 'stationId가 필요합니다.' });
      }
      const rawKey = (process.env.DATA_GO_KR_KEY || '').trim();
      // 공공데이터포털 키가 Encoding/Decoding 어느 쪽으로 저장돼 있어도 안전하게 처리
      const encodedKey = rawKey.includes('%') ? rawKey : encodeURIComponent(rawKey);
      const url = `https://apis.data.go.kr/6410000/busarrivalservice/v2/getBusArrivalListv2?format=json&serviceKey=${encodedKey}&stationId=${encodeURIComponent(stationId)}`;
      const r = await fetch(url);
      const text = await r.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = null;
      }
      if (!data) {
        let safePreview = text.slice(0, 200).replace(/serviceKey=[^&\s"'<>]+/gi, 'serviceKey=***');
        if (encodedKey) safePreview = safePreview.split(encodedKey).join('***');
        if (rawKey) safePreview = safePreview.split(rawKey).join('***');
        return res.status(200).json({ arrivals: [], hasRaw: true, errorPreview: safePreview });
      }
      const rawList = data?.response?.msgBody?.busArrivalList;
      const list = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
      const items = list.map(item => ({
        routeId: String(item.routeId || ''),
        routeName: String(item.routeName || item.routeId || ''),
        predictTime1: item.predictTime1 != null ? String(item.predictTime1) : '',
        locationNo1: item.locationNo1 != null ? String(item.locationNo1) : '',
        predictTime2: item.predictTime2 != null ? String(item.predictTime2) : '',
        locationNo2: item.locationNo2 != null ? String(item.locationNo2) : '',
        plateNo1: item.plateNo1 || ''
      }));
      return res.status(200).json({ arrivals: items, hasRaw: items.length > 0 });
    }

    // 5. ODsay 대중교통 길찾기 (직행 / 환승 판별)
    if (type === 'route') {
      if (!sx || !sy || !ex || !ey) {
        return res.status(400).json({ error: '출발지/도착지 좌표가 필요합니다.' });
      }
      const apiKey = encodeURIComponent(process.env.ODSAY_API_KEY || '');
      const url = `https://api.odsay.com/v1/api/searchPubTransPathT?SX=${sx}&SY=${sy}&EX=${ex}&EY=${ey}&apiKey=${apiKey}`;

      const r = await fetch(url, {
        headers: {
          Referer: 'https://suwon-easy-bus.vercel.app/',
          Origin: 'https://suwon-easy-bus.vercel.app'
        }
      });
      const data = await r.json();

      if (data.error) {
        return res.status(200).json({ error: data.error.msg || 'ODsay API 오류', rawError: data.error });
      }

      const paths = data?.result?.path || [];
      const summary = paths.slice(0, 3).map(p => {
        const info = p.info || {};
        const totalTime = info.totalTime || 0;
        const payment = info.payment || 0;
        const busTransitCount = info.busTransitCount || 0;
        const subwayTransitCount = info.subwayTransitCount || 0;
        const totalTransits = Math.max(0, busTransitCount + subwayTransitCount - 1);

        const steps = (p.subPath || [])
          .filter(sp => sp.trafficType === 1 || sp.trafficType === 2)
          .map(sp => {
            if (sp.trafficType === 2) {
              const busNos = (sp.lane || []).map(l => l.busNo).filter(Boolean).join(', ');
              return {
                mode: '버스',
                line: busNos || '버스',
                startName: sp.startName || '',
                endName: sp.endName || '',
                stationCount: sp.stationCount || 0,
                sectionTime: sp.sectionTime || 0
              };
            } else {
              const subName = (sp.lane || []).map(l => l.name).filter(Boolean).join(', ');
              return {
                mode: '지하철',
                line: subName || '지하철',
                startName: sp.startName || '',
                endName: sp.endName || '',
                stationCount: sp.stationCount || 0,
                sectionTime: sp.sectionTime || 0
              };
            }
          });

        return {
          pathType: p.pathType,
          totalTime,
          payment,
          transferCount: totalTransits,
          isDirect: totalTransits === 0,
          steps
        };
      });

      return res.status(200).json({ routes: summary });
    }

    return res.status(400).json({ error: '알 수 없는 요청입니다.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
