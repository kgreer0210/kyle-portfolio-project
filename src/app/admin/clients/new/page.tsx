import CreateClientForm from "@/components/crm/CreateClientForm";

export default function AdminCreateClientPage() {
  return (
    <main className="space-y-6">
      <div>
        <p className="text-xs font-medium text-blue-ncs">
          New Client
        </p>
        <h2 className="mt-2 text-3xl font-semibold text-white">
          Create a client
        </h2>
        <p className="mt-3 max-w-3xl text-sm leading-7 text-text-secondary">
          Add the client record and portal access. Project work is tracked in
          Notion.
        </p>
      </div>

      <section className="rounded-[2rem] border border-penn-blue bg-oxford-blue/80 p-6 md:p-8">
        <CreateClientForm />
      </section>
    </main>
  );
}
