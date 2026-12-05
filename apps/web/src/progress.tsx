export function WaitProgress({label}: {label: string}) {
  return (
    <div className="wait-progress">
      <span>{label}</span>
      <progress className="wait-native-progress" aria-label={label}/>
    </div>
  )
}
