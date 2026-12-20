export default function BankErrorLine({ error }: { error: string }) {
  return error ? (
    <p role="alert" className="mt-3 text-sm text-red-300">
      {error}
    </p>
  ) : null;
}
