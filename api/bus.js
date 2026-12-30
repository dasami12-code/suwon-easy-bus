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

    // 2. 큰 건물·상호(랜드마크)만 검색 (마트, 병원, 은행, 지하철역, 학교)
    if (type === 'landmarks') {
      const categories = ['MT1', 'HP8', 'BK9', 'SW8', 'SC4'];
      const results = [];
      for (const code of categories) {
        const url = `https://dapi.kakao.com/v2/local/search/category.json?category_group_code=${code}&x=${x}&y=${y}&radius=500&size=2&sort=distance`;
        const r = await fetch(url, {
          headers: { Authorization: `KakaoAK ${process.env.KAKAO_REST_API_KEY}` }
        });
        const data = await r.json();
        if (data.documents) {
          results.push(...data.documents);
        }
      }
      return res.status(200).json({ documents: results });
    }

    // 3. 주변 버스정류소 조회 (경기데이터드림) - 내 좌표 기준 가까운 순 정렬
    if (type === 'stops') {
      const url = `https://openapi.gg.go.kr/BusStation?KEY=${process.env.GG_DATA_KEY}&Type=json&pSize=500&SIGUN_NM=수원시`;
      const r = await fetch(url);
      const data = await r.json();
      const rows = data?.BusStation?.[1]?.row || [];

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

        const nearby = rows
          .filter(st => st.WGS84_LAT && st.WGS84_LOGT)
          .map(st => ({
            name: st.STATION_NM_INFO,
            stationId: st.STATION_ID,
            mobileNo: st.MOBILE_NO_INFO,
            lat: Number(st.WGS84_LAT),
            lng: Number(st.WGS84_LOGT),
            distance: calcDist(Number(st.WGS84_LAT), Number(st.WGS84_LOGT))
          }))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, 6);

        return res.status(200).json({ stops: nearby });
      }

      return res.status(200).json({ stops: rows.slice(0, 20) });
    }

    // 4. 실시간 버스 도착정보 조회 (공공데이터포털)
    if (type === 'arrival') {
      const url = `https://apis.data.go.kr/6410000/busarrivalservice/getBusArrivalList?serviceKey=${process.env.DATA_GO_KR_KEY}&stationId=${encodeURIComponent(stationId)}`;
      const r = await fetch(url);
      const text = await r.text();
      return res.status(200).json({ raw: text });
    }

    return res.status(400).json({ error: '알 수 없는 요청입니다.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
