export default async function handler(req, res) {
  const { type, query, x, y, stationId } = req.query;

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

    // 4. 실시간 버스 도착정보 조회 (공공데이터포털) - XML <busArrivalList> 간단 파싱
    if (type === 'arrival') {
      if (!stationId) {
        return res.status(400).json({ error: 'stationId가 필요합니다.' });
      }
      const url = `https://apis.data.go.kr/6410000/busarrivalservice/getBusArrivalList?serviceKey=${process.env.DATA_GO_KR_KEY}&stationId=${encodeURIComponent(stationId)}`;
      const r = await fetch(url);
      const xml = await r.text();
      const arrivals = [];
      const hasError = /<(errMsg|errorMsg|returnAuthMsg|returnReasonCode)>|SERVICE ERROR/i.test(xml);
      if (!hasError) {
        const blockRe = /<busArrivalList>([\s\S]*?)<\/busArrivalList>/g;
        let bm;
        while ((bm = blockRe.exec(xml))) {
          const block = bm[1];
          const item = {};
          const tagRe = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
          let m;
          while ((m = tagRe.exec(block))) {
            item[m[1]] = m[2].trim();
          }
          if (!item.routeName) item.routeName = item.routeNm || '';
          arrivals.push(item);
        }
      }
      return res.status(200).json({ arrivals, hasRaw: xml.length > 0 });
    }

    return res.status(400).json({ error: '알 수 없는 요청입니다.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
