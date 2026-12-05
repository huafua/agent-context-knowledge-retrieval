import { registerSource } from "./core/source-installer.js";

const mockEmployees = [
    { id: 'EMP001', name: 'Alice Smith', department: 'Human Resources', role: 'HR Director', email: 'alice.smith@example.com' },
    { id: 'EMP002', name: 'Bob Jones', department: 'Engineering', role: 'Lead Architect', email: 'bob.jones@example.com' },
    { id: 'EMP003', name: 'Charlie Brown', department: 'Marketing', role: 'Growth Specialist', email: 'charlie.brown@example.com' },
    { id: 'EMP004', name: 'Diana Prince', department: 'Finance', role: 'Financial Analyst', email: 'diana.prince@example.com' },
    { id: 'EMP005', name: 'Evan Wright', department: 'Human Resources', role: 'Talent Acquisition', email: 'evan.wright@example.com' }
];

// Register source with SupportedApi route and callback mappings
registerSource(
    'human resource',
    'human resource management, please assist with employee data',
    [
        {
            name: 'get_all_employees',
            pathname: '/get_all_employees',
            description: "get all employees' detail informations",
            method: "GET",
            arguments: {},
            handler: (server, req, res) => {
                res.json({
                    status: 'success',
                    count: mockEmployees.length,
                    employees: mockEmployees
                });
            }
        },
        {
            name: 'get_employee_detail_by_id',
            pathname: '/get_employee_detail_by_id',
            description: "get one employee detail by id",
            method: 'POST',
            arguments: {
                body: {
                    id: {
                        type: 'string',
                        description: 'employee id'
                    }
                }
            },
            handler: (server, req, res) => {
                const id = req.body?.id || req.searchParams?.get('id');
                const employee = mockEmployees.find(e => e.id === id);
                if (!employee) {
                    return res.json({ status: 'error', error: 'Employee not found' }, 404);
                }
                res.json({
                    status: 'success',
                    employee
                });
            }
        }
    ],
    'http://127.0.0.1:3000/register',
    process.env.REGISTRY_API_KEY || 'rc_live_secret_key_2026'
).then(result => {
    console.log('Source registered:', result);
}).catch(err => {
    console.error('Failed to register source:', err);
});
