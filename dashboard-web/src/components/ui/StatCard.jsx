export default function StatCard({ title, value, icon: Icon, color = 'emerald', trend, subtitle }) {
  const colorMap = {
    indigo: { bg: 'bg-emerald-50', icon: 'bg-[#00a884]', text: 'text-[#008069]' },
    emerald: { bg: 'bg-emerald-50', icon: 'bg-[#00a884]', text: 'text-[#008069]' },
    amber: { bg: 'bg-amber-50', icon: 'bg-amber-500', text: 'text-amber-600' },
    rose: { bg: 'bg-rose-50', icon: 'bg-rose-500', text: 'text-rose-600' },
    violet: { bg: 'bg-teal-50', icon: 'bg-teal-600', text: 'text-teal-700' },
  };
  const c = colorMap[color] || colorMap.emerald;

  return (
    <div className="bg-white rounded-2xl p-5 shadow-sm border border-gray-100 hover:shadow-md transition-shadow duration-200">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">{title}</p>
          <p className="text-2xl font-bold text-gray-900">{value}</p>
          {subtitle && <p className="text-xs text-gray-400 mt-1">{subtitle}</p>}
        </div>
        <div className={`${c.icon} w-11 h-11 rounded-xl flex items-center justify-center shadow-sm`}>
          <Icon size={20} className="text-white" />
        </div>
      </div>
      {trend !== undefined && (
        <div className={`mt-3 text-xs font-medium ${trend >= 0 ? 'text-emerald-600' : 'text-rose-500'}`}>
          {trend >= 0 ? '↑' : '↓'} {Math.abs(trend)}% from last week
        </div>
      )}
    </div>
  );
}
