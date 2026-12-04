using System.Text.Json;

namespace MigrationNotebook;

// One process, one synthetic note. No concurrent multi-process writer contract.
public sealed class NoteStore
{
    private readonly object gate = new();
    private readonly string file;

    public NoteStore()
    {
        var directory = Environment.GetEnvironmentVariable("NOTEBOOK_DATA_DIR")
            ?? throw new InvalidOperationException("Set NOTEBOOK_DATA_DIR to an absolute disposable directory.");
        if (!Path.IsPathFullyQualified(directory))
            throw new InvalidOperationException("NOTEBOOK_DATA_DIR must be absolute.");
        Directory.CreateDirectory(directory);
        file = Path.Combine(directory, "note.json");
    }

    public Note Read()
    {
        lock (gate)
        {
            if (!File.Exists(file)) return new("Public fixture: edit this note.");
            if (new FileInfo(file).Length > 4096) throw new InvalidDataException("Note exceeds the fixture budget.");
            return JsonSerializer.Deserialize<Note>(File.ReadAllText(file))
                ?? throw new InvalidDataException("Invalid note.");
        }
    }

    public void Save(Note value)
    {
        lock (gate)
        {
            var temporary = file + ".pending";
            using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, value);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, file, overwrite: true);
        }
    }
}
