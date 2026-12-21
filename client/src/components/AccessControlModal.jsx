import React, { useState, useEffect } from 'react';
import { X, Shield, KeyRound, Ban, CheckCircle2, LogOut, UserPlus, RefreshCw, AlertCircle } from 'lucide-react';

export default function AccessControlModal({ currentUser, onClose }) {
  const isAdmin = currentUser?.role === 'Admin / Owner';
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(isAdmin);
  const [statusMsg, setStatusMsg] = useState(null); // { type: 'ok' | 'err', text }

  // Admin reset password inline state
  const [resetTargetId, setResetTargetId] = useState(null);
  const [resetPassword, setResetPassword] = useState('');

  // Admin add user form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newRole, setNewRole] = useState('Marketing Executive');
  const [newUserPassword, setNewUserPassword] = useState('');

  // Self-service password change
  const [currentPassword, setCurrentPassword] = useState('');
  const [myNewPassword, setMyNewPassword] = useState('');
  const [myConfirmPassword, setMyConfirmPassword] = useState('');

  useEffect(() => {
    if (isAdmin) fetchUsers();
  }, [isAdmin]);

  const fetchUsers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/auth/users');
      const json = await res.json();
      if (json.success) setUsers(json.users || []);
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Failed to load user list.' });
    } finally {
      setLoading(false);
    }
  };

  const handleToggleActive = async (u) => {
    const nextActive = !u.is_active;
    const confirmText = nextActive
      ? `Re-enable access for ${u.display_name} (@${u.username})?`
      : `BLOCK ${u.display_name} (@${u.username}) and log them out of all devices immediately?`;
    if (!window.confirm(confirmText)) return;

    setStatusMsg(null);
    try {
      const res = await fetch(`/api/auth/users/${encodeURIComponent(u.id)}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: nextActive })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setStatusMsg({ type: 'err', text: json.error || 'Could not update status.' });
        return;
      }
      setStatusMsg({ type: 'ok', text: json.message || 'Status updated.' });
      fetchUsers();
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Network error updating user status.' });
    }
  };

  const handleResetPassword = async (e, u) => {
    e.preventDefault();
    if (resetPassword.length < 6) {
      setStatusMsg({ type: 'err', text: 'New password must be at least 6 characters.' });
      return;
    }
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/auth/users/${encodeURIComponent(u.id)}/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ new_password: resetPassword })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setStatusMsg({ type: 'err', text: json.error || 'Could not reset password.' });
        return;
      }
      setStatusMsg({ type: 'ok', text: json.message || 'Password updated.' });
      setResetTargetId(null);
      setResetPassword('');
      fetchUsers();
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Network error resetting password.' });
    }
  };

  const handleRevokeSessions = async (u) => {
    if (!window.confirm(`Force log out ${u.display_name} (@${u.username}) from all phones & computers?`)) return;
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/auth/users/${encodeURIComponent(u.id)}/revoke`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setStatusMsg({ type: 'err', text: json.error || 'Failed to revoke sessions.' });
        return;
      }
      setStatusMsg({ type: 'ok', text: json.message || 'All sessions revoked.' });
      fetchUsers();
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Network error revoking sessions.' });
    }
  };

  const handleAddUser = async (e) => {
    e.preventDefault();
    setStatusMsg(null);
    try {
      const res = await fetch('/api/auth/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newUsername,
          display_name: newDisplayName,
          role: newRole,
          password: newUserPassword
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setStatusMsg({ type: 'err', text: json.error || 'Could not create user.' });
        return;
      }
      setStatusMsg({ type: 'ok', text: `Created user @${json.user.username}. Share the login details securely.` });
      setShowAddForm(false);
      setNewUsername('');
      setNewDisplayName('');
      setNewUserPassword('');
      fetchUsers();
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Network error creating user.' });
    }
  };

  const handleSelfPasswordChange = async (e) => {
    e.preventDefault();
    setStatusMsg(null);
    if (myNewPassword.length < 6) {
      setStatusMsg({ type: 'err', text: 'New password must be at least 6 characters.' });
      return;
    }
    if (myNewPassword !== myConfirmPassword) {
      setStatusMsg({ type: 'err', text: 'New passwords do not match.' });
      return;
    }
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: currentPassword, new_password: myNewPassword })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setStatusMsg({ type: 'err', text: json.error || 'Could not change password.' });
        return;
      }
      setStatusMsg({ type: 'ok', text: json.message || 'Password updated.' });
      setCurrentPassword('');
      setMyNewPassword('');
      setMyConfirmPassword('');
    } catch (_) {
      setStatusMsg({ type: 'err', text: 'Network error changing password.' });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 sm:p-4">
      <div className="bg-[#0b1120] border border-white/[0.12] rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.08] bg-[#070b14]/70">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
              <Shield className="w-4 h-4 text-sky-400" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-extrabold text-white">
                {isAdmin ? 'Security & Staff Access Control' : 'Change My Password'}
              </h2>
              <p className="text-[11px] text-slate-400">
                Signed in as <span className="text-sky-300 font-semibold">{currentUser?.display_name}</span> (@{currentUser?.username})
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.1] text-slate-400 hover:text-white transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5">
          {statusMsg && (
            <div className={`px-3.5 py-2.5 rounded-xl text-xs border flex items-center gap-2 ${
              statusMsg.type === 'ok'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
            }`}>
              {statusMsg.type === 'ok'
                ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                : <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />}
              <span>{statusMsg.text}</span>
            </div>
          )}

          {/* Admin Staff Accounts Section */}
          {isAdmin && (
            <div className="space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Staff Login Accounts
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    onClick={fetchUsers}
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-xs text-slate-300 flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" /> Refresh
                  </button>
                  <button
                    onClick={() => setShowAddForm(v => !v)}
                    className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white flex items-center gap-1.5 cursor-pointer"
                  >
                    <UserPlus className="w-3.5 h-3.5" /> Add Staff
                  </button>
                </div>
              </div>

              {showAddForm && (
                <form onSubmit={handleAddUser} className="p-4 rounded-xl bg-[#070b14] border border-sky-500/30 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    required
                    value={newUsername}
                    onChange={e => setNewUsername(e.target.value)}
                    placeholder="Username (e.g. rohit)"
                    className="px-3 py-2 rounded-lg bg-[#0b1120] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                  <input
                    required
                    value={newDisplayName}
                    onChange={e => setNewDisplayName(e.target.value)}
                    placeholder="Full Name (e.g. Rohit Kumar)"
                    className="px-3 py-2 rounded-lg bg-[#0b1120] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                  <select
                    value={newRole}
                    onChange={e => setNewRole(e.target.value)}
                    className="px-3 py-2 rounded-lg bg-[#0b1120] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
                  >
                    <option value="Marketing Executive">Marketing Executive (Field)</option>
                    <option value="Telephonic Executive">Telephonic Executive</option>
                    <option value="Yug (Calling Executive)">Yug (Calling Executive)</option>
                    <option value="Admin / Owner">Admin / Owner</option>
                  </select>
                  <input
                    required
                    type="text"
                    value={newUserPassword}
                    onChange={e => setNewUserPassword(e.target.value)}
                    placeholder="Password (min 6 chars)"
                    className="px-3 py-2 rounded-lg bg-[#0b1120] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                  <div className="sm:col-span-2 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowAddForm(false)}
                      className="px-3 py-1.5 rounded-lg bg-white/[0.05] text-xs text-slate-300 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white cursor-pointer"
                    >
                      Create Account
                    </button>
                  </div>
                </form>
              )}

              {loading ? (
                <div className="text-center py-6 text-xs text-slate-400">Loading accounts...</div>
              ) : (
                <div className="space-y-2.5">
                  {users.map(u => (
                    <div
                      key={u.id}
                      className={`p-3.5 rounded-xl border transition ${
                        u.is_active
                          ? 'bg-[#070b14]/80 border-white/[0.08]'
                          : 'bg-rose-950/20 border-rose-500/30'
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-white">{u.display_name}</span>
                            <span className="text-[11px] font-mono text-slate-400">@{u.username}</span>
                            <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${
                              u.is_active
                                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                : 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                            }`}>
                              {u.is_active ? 'Active' : 'Blocked'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            Role: <span className="text-slate-200">{u.role}</span>
                            {u.last_login_at && (
                              <> &bull; Last login: <span className="font-mono">{u.last_login_at.slice(0, 16).replace('T', ' ')} UTC</span></>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            onClick={() => {
                              setResetTargetId(resetTargetId === u.id ? null : u.id);
                              setResetPassword('');
                            }}
                            className="px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                          >
                            <KeyRound className="w-3 h-3" /> Reset Password
                          </button>
                          <button
                            onClick={() => handleRevokeSessions(u)}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                            title="Log this user out from all phones and laptops"
                          >
                            <LogOut className="w-3 h-3" /> Logout All
                          </button>
                          {u.id !== currentUser?.id && (
                            <button
                              onClick={() => handleToggleActive(u)}
                              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center gap-1 cursor-pointer ${
                                u.is_active
                                  ? 'bg-rose-500/15 hover:bg-rose-500/25 border-rose-500/30 text-rose-300'
                                  : 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/30 text-emerald-300'
                              }`}
                            >
                              {u.is_active ? <><Ban className="w-3 h-3" /> Block</> : <><CheckCircle2 className="w-3 h-3" /> Enable</>}
                            </button>
                          )}
                        </div>
                      </div>

                      {resetTargetId === u.id && (
                        <form onSubmit={(e) => handleResetPassword(e, u)} className="mt-3 pt-3 border-t border-white/[0.06] flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            autoFocus
                            value={resetPassword}
                            onChange={e => setResetPassword(e.target.value)}
                            placeholder={`Enter new password for @${u.username} (min 6 chars)`}
                            className="flex-1 px-3 py-2 rounded-lg bg-[#0b1120] border border-sky-500/40 text-xs text-white focus:outline-none"
                          />
                          <button
                            type="submit"
                            className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white cursor-pointer"
                          >
                            Save New Password
                          </button>
                        </form>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Self-service Password Change */}
          <form onSubmit={handleSelfPasswordChange} className="pt-4 border-t border-white/[0.08] space-y-3">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
              Change My Own Password (@{currentUser?.username})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                type="password"
                required
                value={currentPassword}
                onChange={e => setCurrentPassword(e.target.value)}
                placeholder="Current password"
                className="px-3 py-2 rounded-lg bg-[#070b14] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
              />
              <input
                type="password"
                required
                value={myNewPassword}
                onChange={e => setMyNewPassword(e.target.value)}
                placeholder="New password (min 6 chars)"
                className="px-3 py-2 rounded-lg bg-[#070b14] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
              />
              <input
                type="password"
                required
                value={myConfirmPassword}
                onChange={e => setMyConfirmPassword(e.target.value)}
                placeholder="Confirm new password"
                className="px-3 py-2 rounded-lg bg-[#070b14] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-500"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white cursor-pointer"
              >
                Update My Password
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
