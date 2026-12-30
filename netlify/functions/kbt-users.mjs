// Hàm máy chủ quản lý người dùng KBT Cost (chỉ quản trị gọi được).
// Cần 2 biến môi trường trên Netlify: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (khóa bí mật – KHÔNG để trong mã).
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const DOMAIN = process.env.KBT_USER_DOMAIN || 'kbt.app';
const SECS = ['bep', 'bar', 'sot', 'khac'];
const BAN_FOREVER = '876000h';

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

async function sb(path, opt = {}) {
  const r = await fetch(SB_URL + path, { ...opt, headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'content-type': 'application/json', ...(opt.headers || {}) } });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = t; }
  if (!r.ok) throw new Error(viMsg((d && (d.msg || d.message || d.error_description || d.error)) || ('HTTP ' + r.status)));
  return d;
}
function viMsg(m) {
  m = String(m);
  if (/already been registered|already exists|duplicate/i.test(m)) return 'Tên đăng nhập này đã có người dùng.';
  if (/password/i.test(m) && /(short|weak|least|characters)/i.test(m)) return 'Mật khẩu quá yếu hoặc quá ngắn.';
  return m;
}
const cleanSecs = a => [...new Set((Array.isArray(a) ? a : []).filter(s => SECS.includes(s)))];
const uname = email => String(email || '').replace('@' + DOMAIN, '');

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'Chỉ nhận POST' });
  if (!SB_URL || !KEY) return json(500, { error: 'Máy chủ chưa cấu hình SUPABASE_URL và SUPABASE_SERVICE_ROLE_KEY trên Netlify.' });

  // 1) Xác thực người gọi bằng phiên đăng nhập của họ, và phải là quản trị đang hoạt động
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return json(401, { error: 'Chưa đăng nhập.' });
  const ur = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: KEY, Authorization: 'Bearer ' + tok } });
  if (!ur.ok) return json(401, { error: 'Phiên đăng nhập đã hết hạn. Đăng xuất rồi đăng nhập lại.' });
  const caller = await ur.json();
  let body = {}; try { body = await req.json(); } catch (e) { }

  try {
    const m = await sb(`/rest/v1/kbt_members?user_id=eq.${encodeURIComponent(caller.id)}&select=role,active`);
    if (!m?.[0] || m[0].role !== 'admin' || m[0].active === false) return json(403, { error: 'Chỉ quản trị mới được quản lý người dùng.' });

    switch (body.action) {
      case 'list': {
        const members = await sb('/rest/v1/kbt_members?select=*');
        const au = await sb('/auth/v1/admin/users?page=1&per_page=1000');
        const byId = Object.fromEntries((members || []).map(x => [x.user_id, x]));
        const users = (au.users || []).map(u => { const x = byId[u.id] || {}; return {
          id: u.id, email: u.email, username: x.username || uname(u.email), name: x.full_name || '',
          role: x.role || 'viewer', sections: Array.isArray(x.sections) ? x.sections : [], active: byId[u.id] ? x.active !== false : false,
          last_sign_in_at: u.last_sign_in_at || null, created_at: u.created_at || null }; });
        return json(200, { users });
      }
      case 'create': {
        const username = String(body.username || '').trim().toLowerCase();
        const name = String(body.name || '').trim().slice(0, 80);
        const password = String(body.password || '');
        const sections = cleanSecs(body.sections);
        if (!/^[a-z0-9._-]{3,40}$/.test(username)) return json(400, { error: 'Tên đăng nhập không hợp lệ.' });
        if (password.length < 8) return json(400, { error: 'Mật khẩu cần ít nhất 8 ký tự.' });
        if (!sections.length) return json(400, { error: 'Chọn ít nhất 1 khu vực được xem.' });
        const u = await sb('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email: `${username}@${DOMAIN}`, password, email_confirm: true, user_metadata: { full_name: name } }) });
        const id = u.id || u.user?.id;
        try {
          await sb('/rest/v1/kbt_members', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({ user_id: id, role: 'viewer', full_name: name, username, sections, active: true }) });
        } catch (e) { await sb('/auth/v1/admin/users/' + id, { method: 'DELETE' }).catch(() => { }); throw e; }
        return json(200, { ok: true, id });
      }
      case 'update': {
        const id = String(body.id || '');
        if (!id) return json(400, { error: 'Thiếu tài khoản.' });
        if (id === caller.id) return json(400, { error: 'Không tự đổi quyền hoặc khóa tài khoản quản trị của chính mình.' });
        const t = await sb(`/rest/v1/kbt_members?user_id=eq.${encodeURIComponent(id)}&select=role`);
        if (t?.[0]?.role === 'admin') return json(400, { error: 'Không sửa tài khoản quản trị ở đây.' });
        const patch = {};
        if ('sections' in body) patch.sections = cleanSecs(body.sections);
        if ('name' in body) patch.full_name = String(body.name || '').trim().slice(0, 80);
        if ('active' in body) patch.active = !!body.active;
        if (!Object.keys(patch).length) return json(400, { error: 'Không có gì để lưu.' });
        if (!t?.[0]) { // tài khoản cũ chưa có dòng phân quyền: tạo mới
          const au = await sb('/auth/v1/admin/users/' + id);
          await sb('/rest/v1/kbt_members', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ user_id: id, role: 'viewer', username: uname(au.email), sections: [], active: true, ...patch }) });
        } else {
          await sb(`/rest/v1/kbt_members?user_id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) });
        }
        if ('active' in patch) await sb('/auth/v1/admin/users/' + id, { method: 'PUT', body: JSON.stringify({ ban_duration: patch.active ? 'none' : BAN_FOREVER }) });
        return json(200, { ok: true });
      }
      case 'resetpw': {
        const id = String(body.id || ''), password = String(body.password || '');
        if (!id) return json(400, { error: 'Thiếu tài khoản.' });
        if (password.length < 8) return json(400, { error: 'Mật khẩu cần ít nhất 8 ký tự.' });
        const t = await sb(`/rest/v1/kbt_members?user_id=eq.${encodeURIComponent(id)}&select=role`);
        if (t?.[0]?.role === 'admin' && id !== caller.id) return json(400, { error: 'Không đặt lại mật khẩu quản trị khác ở đây.' });
        await sb('/auth/v1/admin/users/' + id, { method: 'PUT', body: JSON.stringify({ password }) });
        return json(200, { ok: true });
      }
      default: return json(400, { error: 'Thao tác không hợp lệ.' });
    }
  } catch (e) {
    return json(400, { error: e.message || 'Lỗi máy chủ' });
  }
};
