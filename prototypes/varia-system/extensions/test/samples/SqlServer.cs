using Microsoft.Data.SqlClient;
using Varia.Proof.Shared;

namespace Samples;

/// <summary>Microsoft's driver has a library for each system. The one that fits none only says that it is not supported.</summary>
public sealed class SqlServer : ISample
{
    public string Run(string input)
    {
        try
        {
            using var connection = new SqlConnection(input);
            connection.Open();
            return "connected";
        }
        // Nothing listens there. An answer from the network layer means that the driver, and what it needs, was loaded.
        catch (SqlException error) { return $"SqlException {error.Class}"; }
    }
}
